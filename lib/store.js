/**
 * The LCM archive store.
 *
 * Responsibilities, mirroring `opencode-lcm`'s `SqliteLcmStore`:
 *   - capture session-log messages into a searchable archive
 *   - build deterministic summary nodes with a parent/child tree
 *   - answer scoped search across session / root / worktree / all
 *   - recall archived context for the current turn
 *   - externalize oversized payloads as deduplicated artifacts
 *   - answer retention, compaction, doctor and snapshot operations
 *
 * Every read path degrades gracefully: a failed capture must never break a
 * conversation, so callers in `index.js` wrap store calls and log failures
 * instead of propagating them into the agent loop.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { SCHEMA_VERSION, artifactsContentTextIsNotNull, inTransaction, openArchive, parseJson, plain, plainAll, readMeta, rebuildArtifactsTableIfNeeded, writeMeta } from './db.js';
import { messageOfEvent, isMessageEventType, normalizeMessage, summarizeMessage } from './messages.js';
import { compilePrivacy } from './privacy.js';
import { COMPACTION_SPAN_FIELDS, eventPayloadJson, filePathOfArguments, int, nz, worktreeKeyOf } from './store/support.js';
import { attachSearch } from './store/search.js';
import { attachArtifacts } from './store/artifacts.js';
import { attachSummaries } from './store/summaries.js';
import { attachSessions } from './store/sessions.js';
import { attachState } from './store/state.js';
import { attachAdmin } from './store/admin.js';
import { cosineStored } from './vectors.js';
import { confidenceFor, filterTokensByTfidf, rankSearchCandidates } from './ranking.js';
import {
  INDEX_VERSION,
  buildFtsQuery,
  buildSnippet,
  collapseWhitespace,
  compressText,
  deepFreeze,
  escapeLike,
  explodeForIndex,
  formatBytes,
  hashContent,
  isCjkRun,
  pluralize,
  queryPhrases,
  shortNodeId,
  tokenizeQuery,
  truncate,
  unindexableRuns,
} from './text.js';
import {
  blobStats,
  compactDatabase,
  doctor,
  gcBlobs,
  importSnapshot,
  exportSnapshot,
  retentionPrune,
  retentionReport,
  sessionsRootFor,
} from './maintenance.js';


export class LcmStore {
  /**
   * @param {object} options
   * @param {ReturnType<import('./config.js').resolveConfig>} options.config
   * @param {{info: Function, warn: Function, debug: Function, error: Function}} options.logger
   */
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.privacy = compilePrivacy(config.privacy);
    /** @type {import('node:sqlite').DatabaseSync|undefined} */
    this.db = undefined;
    this.dbPath = undefined;
    this.ready = false;
    this.initError = undefined;
    /** Reusable statement cache: preparing on every call is measurably slower. */
    this.statements = new Map();
    /** Last automatic-retrieval telemetry per session, for `lcm_retrieval_debug`. */
    this.retrievalDebug = new Map();
    /** Document-frequency cache used by TF-IDF token filtering. */
    this.docFreqCache = new Map();
    /** Counters surfaced by `lcm_status`. */
    this.counters = {
      capturedMessages: 0,
      capturedEvents: 0,
      captureFailures: 0,
      summaryRebuilds: 0,
      /** Times `maxRecallMessagesPerSession` prevented another injection. */
      recallCapReached: 0,
    };
    /**
     * `callId -> tool name`, folded from `tool/call` events in log order.
     *
     * A `tool/result` message carries only its `toolCallId`, so this pairing is
     * what lets the privacy `excludeToolPrefixes` policy match a tool result.
     */
    this.toolCalls = new Map();
    /** `callId -> path` for calls that read a file, so the artifact can point at it. */
    this.toolPaths = new Map();
    this.ftsAvailable = true;
  }

  /** Open the database. Throws only when the archive itself cannot be opened. */
  init() {
    const directory = this.config.storeDir ?? join(process.cwd(), '.lcm');
    this.dbPath = join(directory, 'lcm.db');
    const opened = openArchive(this.dbPath);
    // Accept a bare database handle too: a module generation cached across a fiber
    // reload can pair an older db.js with this store, and failing activation over
    // that would be far worse than skipping a migration.
    this.db = opened?.db ?? opened;
    const upgraded = opened?.upgraded === true;
    this.ready = true;
    // The version bump is not the migration's condition. `openArchive` stamps
    // `schema_version = 4` on the way in, so gating on `upgraded` made a failed
    // migration permanent: the next start saw version 4, skipped the retry, and
    // left every legacy body in place forever. The condition is the archive's own
    // state instead, which is what makes the retry possible -- and what keeps the
    // invariant explicit: after a successful init,
    // `stats().artifactInlineBodyChars` is 0.
    if (upgraded || this.artifactBodyMigrationNeeded()) {
      try {
        const migrated = this.migrateArtifactBodies();
        if (migrated > 0) this.logger?.info?.(`[lcm] moved ${migrated} artifact bodies into content-addressed blobs`);
      } catch (error) {
        // Loud but non-fatal: the archive stays usable with the bodies inline. It
        // does not read as success either -- the bodies are still there, so
        // `stats().artifactInlineBodyChars` stays non-zero and the next start
        // retries, which is the whole point of not gating on the version bump.
        this.logger?.warn?.(
          `[lcm] artifact body migration failed; bodies stay in place and the next start retries: ${error?.message ?? error}`,
        );
      }
    }
    if (upgraded || this.searchIndexNeeded()) {
      // The search tables are derived and their format is part of the schema, so
      // this runs whenever the archive's recorded index version is not this one --
      // not only on a version bump. `openArchive` drops those tables before it
      // stamps the new version, so a rebuild that fails there leaves an empty
      // index; gating on the bump would then never retry, and the next start would
      // happily query empty tables and report FTS as healthy.
      try {
        const documents = this.rebuildSearchIndexes();
        writeMeta(this.db, 'search_index_version', INDEX_VERSION);
        this.logger?.info?.(`[lcm] rebuilt the search index for index version ${INDEX_VERSION}: ${documents} documents`);
      } catch (error) {
        // The marker stays behind, so the next start tries again instead of
        // trusting an index that is empty or older than the schema. `ftsAvailable`
        // alone cannot carry that: it lives in memory and resets on restart.
        this.ftsAvailable = false;
        this.logger?.warn?.(
          `[lcm] search index rebuild failed; substring search for this run, and the next start retries: ${error?.message ?? error}`,
        );
      }
    }
    return this;
  }




  close() {
    if (this.db) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // A checkpoint failure must not block unload.
      }
      try {
        this.db.close();
      } catch {
        // Already closed.
      }
      this.db = undefined;
    }
    this.statements.clear();
    this.ready = false;
  }



  /** Prepare (and cache) one statement. */
  stmt(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  run(sql, ...params) {
    return this.stmt(sql).run(...params.map(nz));
  }

  get(sql, ...params) {
    return plain(this.stmt(sql).get(...params.map(nz)));
  }

  all(sql, ...params) {
    return plainAll(this.stmt(sql).all(...params.map(nz)));
  }

  // ---------------------------------------------------------------- sessions







  // ----------------------------------------------------------------- capture

















  // ------------------------------------------------------------------- scopes




  // -------------------------------------------------------------------- search








  // ----------------------------------------------------------------- summaries







  // ----------------------------------------------------------------- artifacts


  // -------------------------------------------------------------------- resume





  // ------------------------------------------------------- compaction pointer



  // ---------------------------------------------------------------------- pins




  // ------------------------------------------------------- automatic retrieval






  // --------------------------------------------------------------------- stats


  // -------------------------------------------------------------- maintenance









}

attachAdmin(LcmStore);

attachState(LcmStore);

attachSessions(LcmStore);

attachSummaries(LcmStore);

attachArtifacts(LcmStore);

attachSearch(LcmStore);

export { nz, int, worktreeKeyOf, randomUUID, mkdirSync, dirname, readFileSync, writeFileSync, parseJson };
