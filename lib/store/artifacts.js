/**
 * Artifact bodies and the side effects that name them.
 *
 * Split out of `store.js` unchanged: a message whose body is externalised keeps a
 * preview in `messages.text` and the full text in a blob, and these methods are the
 * only place that knows the difference. `captureSideEffectEvent` and the tool-call
 * helpers live here because a side effect is what *points* at an artifact.
 *
 * @module store/artifacts
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  artifactsContentTextIsNotNull,
  inTransaction,
  openArchive,
  parseJson,
  rebuildArtifactsTableIfNeeded,
} from '../db.js';
import {
  escapeLike,
  explodeForIndex,
  hashContent,
  shortNodeId,
  truncate,
} from '../text.js';
import { eventPayloadJson, filePathOfArguments } from './support.js';

/**
 * Whether a read-style tool call asked for only a slice of a file.
 *
 * `read` with `offset`/`limit` (or a line range) never sees the whole file, so a
 * result kept as a reference would later hand `lcm_artifact` the entire file --
 * text the model never saw. Any slice hint routes the result to a stored copy.
 */
function isPartialReadArgs(args) {
  let parsed = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return false;
    }
  }
  if (!parsed || typeof parsed !== 'object') return false;
  return ['offset', 'limit', 'start', 'end', 'startLine', 'endLine', 'start_line', 'end_line', 'range', 'from', 'to'].some(
    (key) => parsed[key] !== undefined && parsed[key] !== null,
  );
}

/** The reference hash recorded for a file: path, size and mtime in one value. */
function fileReferenceHash(sourcePath, stat) {
  return hashContent(`file:${sourcePath}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
}

/** Read at most this many bytes of a referenced file; 20k chars never need more. */
const REFERENCE_READ_BYTES = 80_000;

/**
 * A referenced file beyond this size is refused outright rather than opened.
 * The prefix read below is already bounded (80 KB), so memory never scales
 * with the file; this cap additionally makes "an oversized reference is
 * refused, not read" an observable, testable behaviour.
 */
const REFERENCE_MAX_FILE_BYTES = 64 * 1024 * 1024;

/** @param {Function} StoreClass */
export function attachArtifacts(StoreClass) {
  Object.assign(StoreClass.prototype, {
  /**
   * Whether the schema-4 body layout is still unfulfilled on this archive.
   *
   * Two independent conditions, because either one alone strands the archive:
   * rows still carrying an inline body (a failed or interrupted migration), and
   * a table whose `content_text` is still `NOT NULL` -- which cannot store the
   * NULL body that `insertArtifact` writes, even when no legacy row is left.
   *
   * This is deliberately not "was the version bumped". `openArchive` stamps
   * `schema_version = 4` before this is asked, so a version test answers "yes"
   * exactly once and then skips the retry forever after a failure.
   */
  artifactBodyMigrationNeeded() {
    if (artifactsContentTextIsNotNull(this.db)) return true;
    return this.get('SELECT 1 AS present FROM artifacts WHERE content_text IS NOT NULL LIMIT 1') !== undefined;
  },

  /**
   * Move legacy `artifacts.content_text` bodies into `artifact_blobs`.
   *
   * Schema 4 keeps the text in exactly one place: the content-addressed blob.
   * The body is copied first and the column nulled only afterwards, so the
   * operation is idempotent and interruptible -- a crash between the two leaves
   * a duplicate the next run accepts, never a lost body.
   *
   * A schema-3 table declares `content_text NOT NULL`, which no `UPDATE ... SET
   * content_text = NULL` can satisfy, so the table is rebuilt with the schema-4
   * shape first (see `rebuildArtifactsTableIfNeeded`). Both steps share one
   * transaction: a half-rebuilt table or a half-moved set of bodies must never be
   * visible to the next open.
   *
   * @returns {number} artifacts whose column was cleared
   */
  migrateArtifactBodies() {
    let moved = 0;
    // One transaction: a large archive is thousands of rows, and a partial
    // migration would leave the index rebuilt from a half-moved table.
    inTransaction(this.db, () => {
      if (rebuildArtifactsTableIfNeeded(this.db)) {
        // Every cached statement was prepared against the table that was just
        // dropped. SQLite recompiles them on the next step, but dropping the
        // cache keeps that implicit behaviour from being load-bearing.
        this.statements.clear();
      }
      const rows = this.all(
        'SELECT artifact_id, content_text, content_hash, char_count, created_at FROM artifacts WHERE content_text IS NOT NULL',
      );
      for (const row of rows) {
        const hash = row.content_hash ?? hashContent(row.content_text);
        this.run(
          'INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(content_hash) DO NOTHING',
          hash,
          row.content_text,
          row.char_count ?? String(row.content_text).length,
          row.created_at ?? Date.now(),
        );
        // Reconciliation: the blob is already present, so clearing the column
        // cannot lose the body.
        this.run('UPDATE artifacts SET content_text = NULL, content_hash = ? WHERE artifact_id = ?', hash, row.artifact_id);
        moved += 1;
      }
    });
    return moved;
  },

  captureSideEffectEvent(sessionId, event) {
    const type = event?.type;
    const ts = Number.isFinite(event?.time) ? event.time : Date.now();

    if (type === 'session/title') {
      const data = event.data ?? {};
      const title = data.title ?? data.value ?? data.text;
      if (typeof title === 'string' && title.length > 0) {
        this.run('UPDATE sessions SET title = ?, updated_at = ? WHERE session_id = ?', truncate(title, 400), Date.now(), sessionId);
        return true;
      }
      return false;
    }

    if (type === 'compaction/summary' || type === 'compaction/end') {
      // MAX, not assignment: `compaction/summary` and `compaction/end` both stamp
      // this, and the two can arrive with non-advancing or out-of-order times.
      // Writing the older stamp last moved the marker backwards, which re-armed a
      // note the model had already been shown.
      this.run(
        'UPDATE sessions SET compacted_at = MAX(COALESCE(compacted_at, 0), ?), updated_at = ? WHERE session_id = ?',
        ts,
        Date.now(),
        sessionId,
      );
    }

    if (type === 'feedback/message-delete') {
      const messageId = event.data?.messageId ?? event.data?.message_id ?? event.data?.id;
      if (typeof messageId === 'string') {
        this.run('UPDATE messages SET deleted_at = ? WHERE message_id = ?', ts, messageId);
        // The index row goes with it: `deleted_at` keeps the tombstone out of
        // every query, and `writeSearchIndexRows` skips tombstones too, so an
        // index still holding the row would report permanent drift.
        this.deleteFts('message_fts', 'message_id', messageId);
      }
    }

    const notables = new Set([
      'compaction/start',
      'compaction/end',
      'compaction/summary',
      'session/title',
      'feedback/message-delete',
      'feedback/message-put',
      'turn/start',
      'turn/end',
    ]);
    if (!notables.has(type)) return false;

    this.run(
      'INSERT INTO events (id, session_id, event_type, seq, ts, payload_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
      `${sessionId}:${event.seq}:${type}`,
      sessionId,
      String(type),
      Number.isFinite(event.seq) ? event.seq : -1,
      ts,
      eventPayloadJson(type, event.data),
    );
    return true;
  },

  /** Record the tool name that a `tool/call` event pairs with a call id. */
  rememberToolCall(data) {
    const callId = data?.callId;
    const callName = data?.name;
    if (typeof callId !== 'string' || callId.length === 0) return;
    if (typeof callName !== 'string' || callName.length === 0) return;
    this.toolCalls.delete(callId);
    this.toolCalls.set(callId, callName);
    // A file-reading call names the file it read. Keeping that path lets the archive
    // store a reference instead of a copy -- the file is already on disk, and the
    // copy can only go stale.
    const path = filePathOfArguments(data?.arguments);
    // A read that names a slice (`offset`/`limit`, a line range) returns only part
    // of the file. Keeping a reference would make `lcm_artifact` hand back the whole
    // file later -- text the model never saw. Those results are archived as a copy.
    if (path !== undefined && !isPartialReadArgs(data?.arguments)) this.toolPaths.set(callId, path);
    if (this.toolCalls.size > 20_000) {
      this.toolCalls.delete(this.toolCalls.keys().next().value);
    }
    if (this.toolPaths.size > 20_000) {
      const oldest = this.toolPaths.keys().next().value;
      this.toolPaths.delete(oldest);
    }
  },

  /** The file a tool call read, when its arguments named one. */
  toolPathFor(message) {
    const callId = message?.toolCallId ?? message?.tool_call_id;
    return typeof callId === 'string' ? this.toolPaths.get(callId) : undefined;
  },

  /** Tool name behind a tool-result message, from its call id when needed. */
  toolNameFor(message) {
    if (message?.role !== 'tool') return undefined;
    const direct = message.toolName ?? message.source?.toolName ?? message.source?.name;
    if (typeof direct === 'string' && direct.length > 0) return direct;
    const callId = message.toolCallId;
    return typeof callId === 'string' ? this.toolCalls.get(callId) : undefined;
  },

  /**
   * Insert one artifact, storing its body exactly once.
   *
   * The content-addressed blob owns the text; `artifacts` keeps the preview, the
   * hash and the length, and `artifact()` reads the body back through a join. The
   * upsert clears any legacy `content_text` on the row it replaces, which is what
   * makes the column's remaining presence harmless.
   *
   * Both writes share one transaction: a crash between them would otherwise leave
   * a blob with no referrer, or an artifact pointing at a body that was never
   * written.
   */
  /**
   * The file reference for one artifact, or undefined when the body must be stored.
   *
   * Only an artifact whose text came from a tool call that named a file qualifies,
   * and only while that file still exists at the recorded size -- otherwise the
   * reference would point at something the archive never saw.
   */
  fileReferenceFor(artifact) {
    // A pointer reads the file, not the archive -- so a body that redaction has
    // rewritten must never become one: the file still holds the original text, and
    // "privacy controls run before storage" would stop meaning anything.
    if (artifact?.metadata?.redacted === true) return undefined;
    const sourcePath = artifact?.metadata?.sourcePath;
    if (typeof sourcePath !== 'string' || sourcePath.length === 0) return undefined;
    try {
      const stat = statSync(sourcePath);
      if (!stat.isFile()) return undefined;
      return { hash: fileReferenceHash(sourcePath, stat), size: stat.size };
    } catch {
      return undefined;
    }
  },

  insertArtifact(sessionId, messageId, artifact) {
    // A body that came from a file still on disk is stored as a reference: the file
    // is already there, and a copy can only go stale. The hash is derived from the
    // path plus its stats, so the same file read twice dedupes without comparing
    // megabytes of text.
    const reference = this.fileReferenceFor(artifact);
    const contentHash = reference?.hash ?? artifact.contentHash ?? hashContent(artifact.content);
    const preview = artifact.preview ?? truncate(artifact.content, this.config.artifactPreviewChars);
    const createdAt = Date.now();

    inTransaction(this.db, () => {
      const existingBlob = this.get('SELECT content_hash FROM artifact_blobs WHERE content_hash = ?', contentHash);
      if (!existingBlob) {
        this.run(
          'INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at) VALUES (?, ?, ?, ?, NULL)',
          contentHash,
          // `content_text` is NOT NULL, so a reference stores an empty body and
          // carries the path in `metadata_json` instead of forcing a migration.
          reference ? '' : artifact.content,
          reference ? 0 : artifact.content.length,
          createdAt,
        );
      } else {
        this.run('UPDATE artifact_blobs SET orphaned_at = NULL WHERE content_hash = ?', contentHash);
      }

      this.run(
        `INSERT INTO artifacts (
           artifact_id, session_id, message_id, block_index, artifact_kind, field_name,
           preview_text, content_text, content_hash, metadata_json, char_count, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET
           preview_text = excluded.preview_text,
           content_text = NULL,
           content_hash = excluded.content_hash,
           metadata_json = excluded.metadata_json,
           char_count = excluded.char_count`,
        artifact.artifactId,
        sessionId,
        messageId,
        artifact.blockIndex ?? 0,
        artifact.kind ?? 'unknown',
        artifact.fieldName ?? 'content',
        preview,
        contentHash,
        JSON.stringify(artifact.metadata ?? {}),
        artifact.content.length,
        createdAt,
      );
    });

    // Only the preview is indexed: the body is fetched on demand by
    // `lcm_artifact`, so paying 29.5 MB of n-grams to make it greppable as well
    // is the third copy this layout removes.
    //
    // Same owner rule as messages: the artifact upsert does not move an existing
    // row between sessions, so the search row must carry the row's actual
    // `session_id` rather than the capturing session's.
    const artifactOwner =
      this.get('SELECT session_id FROM artifacts WHERE artifact_id = ?', artifact.artifactId)?.session_id ?? sessionId;

    this.replaceFts('artifact_fts', 'artifact_id', artifact.artifactId, () => {
      this.run(
        'INSERT INTO artifact_fts (session_id, artifact_id, message_id, artifact_kind, created_at, content) VALUES (?, ?, ?, ?, ?, ?)',
        artifactOwner,
        artifact.artifactId,
        messageId,
        artifact.kind ?? 'unknown',
        createdAt,
        explodeForIndex(preview),
      );
    });
  },

  /**
   * Read one externalized artifact by id (or unique id prefix) inside one session.
   *
   * The body comes from the content-addressed blob, not from the `artifacts` row:
   * that join is the whole point of the single-copy layout. A body that is
   * genuinely gone reports as such rather than as an empty success.
   */
  artifact({ artifactId, sessionId, chars }) {
    const select = `SELECT a.*, b.content_text AS blob_text
                      FROM artifacts a
                      LEFT JOIN artifact_blobs b ON b.content_hash = a.content_hash`;
    let row = this.get(`${select} WHERE a.artifact_id = ?`, artifactId);
    if (!row) {
      // `artifactId` is caller text, so escape it before it becomes a LIKE
      // pattern: a bare `%` would otherwise match every artifact. The prefix is
      // resolved inside this session only, so a prefix shared with another
      // project's archive can never be answered from here.
      const pattern = `${escapeLike(artifactId)}%`;
      const matches =
        this.get("SELECT COUNT(*) AS n FROM artifacts WHERE session_id = ? AND artifact_id LIKE ? ESCAPE '\\'", sessionId, pattern)?.n ?? 0;
      if (matches > 1) return `Ambiguous artifact id "${artifactId}" matches ${matches} artifacts; pass a longer id.`;
      row = this.get(
        `${select} WHERE a.session_id = ? AND a.artifact_id LIKE ? ESCAPE '\\' LIMIT 1`,
        sessionId,
        pattern,
      );
    }
    if (!row) return `No artifact matched "${artifactId}".`;
    const limit = Math.min(Math.max(chars ?? this.config.artifactViewChars, 200), 20_000);

    // A file-backed artifact stores no body: read the file the archive pointed at.
    // The recorded hash already covers path + size + mtime, so re-deriving it from
    // the file as it is now tells us whether this is still the file the archive
    // pointed at. Only then is reading it at all the same as the snapshot.
    let storedText = row.blob_text;
    let referenceNote;
    let referenceTotal;
    if (storedText === null || storedText === undefined || storedText === '') {
      const sourcePath = parseJson(row.metadata_json, {})?.sourcePath;
      if (typeof sourcePath === 'string' && sourcePath.length > 0) {
        let stat;
        try {
          stat = statSync(sourcePath);
        } catch (error) {
          return [
            `artifact=${row.artifact_id}`,
            `session=${row.session_id}`,
            `kind=${row.artifact_kind}`,
            `stale-reference source=${sourcePath}: ${error?.message ?? error}`,
            'The body was never copied -- it points at a file that is no longer readable.',
          ].join('\n');
        }
        if (!stat.isFile() || fileReferenceHash(sourcePath, stat) !== row.content_hash) {
          return [
            `artifact=${row.artifact_id}`,
            `session=${row.session_id}`,
            `kind=${row.artifact_kind}`,
            `stale-reference source=${sourcePath}: the file changed after it was archived (size ${stat.size})`,
            'The body was never copied -- it points at a file whose contents are not the ones the archive saw.',
          ].join('\n');
        }
        if (stat.size > REFERENCE_MAX_FILE_BYTES) {
          return [
            `artifact=${row.artifact_id}`,
            `session=${row.session_id}`,
            `kind=${row.artifact_kind}`,
            `reference-too-large source=${sourcePath}: file is ${stat.size} bytes (limit ${REFERENCE_MAX_FILE_BYTES})`,
            'The body was never copied, and a file this large is not read through a reference.',
          ].join('\n');
        }
        try {
          // Read a bounded prefix only. A multi-gigabyte log must not be loaded in
          // full just to show its first 20k characters.
          const bytesToRead = Math.min(stat.size, REFERENCE_READ_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          const fd = openSync(sourcePath, 'r');
          let bytesRead = 0;
          try {
            bytesRead = readSync(fd, buffer, 0, bytesToRead, 0);
          } finally {
            closeSync(fd);
          }
          storedText = buffer.subarray(0, bytesRead).toString('utf8');
          referenceNote = `source=${sourcePath}`;
          referenceTotal = typeof row.char_count === 'number' && row.char_count > 0 ? row.char_count : undefined;
        } catch (error) {
          return [
            `artifact=${row.artifact_id}`,
            `session=${row.session_id}`,
            `kind=${row.artifact_kind}`,
            `stale-reference source=${sourcePath}: ${error?.message ?? error}`,
            'The body was never copied -- it points at a file that is no longer readable.',
          ].join('\n');
        }
      }
    }

    const body = truncate(storedText ?? '', limit);
    const knownLength = referenceTotal ?? storedText?.length;
    return [
      `artifact=${row.artifact_id}`,
      `session=${row.session_id}`,
      `message=${row.message_id}`,
      `kind=${row.artifact_kind}`,
      `field=${row.field_name}`,
      `chars=${row.char_count}`,
      `hash=${shortNodeId(row.content_hash ?? '')}`,
      ...(referenceNote ? [referenceNote] : []),
      storedText === null || storedText === undefined
        ? '--- body unavailable (the blob for this hash is gone) ---'
        : knownLength !== undefined && body.length < knownLength
          ? `--- first ${body.length} of ${knownLength} chars ---`
          : '--- full content ---',
      body,
    ].join('\n');
  }
  });
}
