/**
 * The human-facing `/lcm` command.
 *
 * Everything else this plugin exposes is model-facing (the `lcm_*` tools and the
 * system hint). This is the surface a person drives directly from the composer:
 * one command with subcommands, so it adds a single entry to the command palette
 * instead of eighteen.
 *
 * Command output is human-only by design — it is shown in the UI and is not
 * injected into the conversation — so the wording addresses the operator, not the
 * model. Mutating subcommands are preview-only unless the invocation says
 * `apply`, matching the tools.
 */

import { readSource, renderSource, renderSwitch, switchSource } from './source.js';
import { collapseWhitespace, truncate } from './text.js';
import { runMaintenance } from './maintenance.js';

/** Usage text for `/lcm` with no subcommand, and for `/lcm help`. */
const HELP = [
  'Usage: /lcm <subcommand> [args]',
  '',
  '  status                      archive inventory and retrieval configuration',
  '  quick                       one screen after a compaction: inventory, this session, resume note',
  '  grep <query> [--scope s] [--limit n]   search the archive (s = session|root|worktree|all)',
  '  expand <nodeID|query> [raw] progressively expand summary nodes (raw = include messages)',
  '  describe [scope]            what the archive holds for a scope',
  '  resume                      the durable note that survives a compaction',
  '  lineage                     this session ancestry and children',
  '  debug [Deprecated]          diagnostics of the last automatic recall (off by default; use resume)',
  '  pin [reason] | unpin        protect this session from retention',
  '  blobstats [n]               artifact blob inventory',
  '  gc [apply] [--orphanBlobDays n]   preview or delete orphaned blobs',
  '  compact [apply]             preview or reclaim database space',
  '  doctor [apply] [--reindex] [--integrity]  inspect or repair summaries; --reindex rebuilds the index; --integrity runs quick_check',
  '  retention [apply] [--staleSessionDays n] [--deletedSessionDays n] [--orphanBlobDays n]',
  '                              preview or apply the retention policy',
  '  source [branch]             show, or switch, the checkout the plugin runs from',
].join('\n');

/** Parse `--flag=value` and bare flags out of a subcommand's arguments. */
function parseArgs(tokens) {
  const flags = new Map();
  const positional = [];
  for (const token of tokens) {
    if (token.startsWith('--')) {
      const [key, value] = token.slice(2).split('=');
      flags.set(key, value ?? 'true');
      continue;
    }
    if (token === 'apply' || token === 'raw') {
      flags.set(token, 'true');
      continue;
    }
    positional.push(token);
  }
  return { flags, positional };
}

/** Integer flag with a default, clamped to a sane range. */
function numberFlag(flags, key, fallback, min, max) {
  const raw = flags.get(key);
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** Render grep hits the way the tool does, for a human reader. */
function renderHits(results) {
  if (typeof results === 'string') return results;
  if (results.length === 0) return 'No archived matches found.';
  const blocks = [
    results
      .map((hit) => {
        const provenance = hit.provenance ? ` prov=${hit.provenance}` : '';
        const confidence = hit.confidence ? ` conf=${hit.confidence}` : '';
        const via = hit.via === 'artifact-body' ? ` via=artifact-body artifact=${hit.artifactID ?? '-'}` : '';
        return `[${hit.type}] session=${hit.sessionID ?? '-'} id=${hit.id} score=${Math.round(hit.score ?? 0)}${provenance}${confidence}${via}\n  ${hit.snippet}`;
      })
      .join('\n\n'),
  ];
  if (results.some((hit) => hit.provenance === 'derived' || hit.provenance === 'preview')) {
    // There is no /lcm subcommand for reading an artifact body -- that is the tool.
    blocks.push('prov=derived|preview 不是原文：摘要用 /lcm expand <nodeID>，artifact 正文用 lcm_artifact <id>');
  }
  return blocks.join('\n\n');
}

/**
 * Build the `/lcm` command definition.
 *
 * @param {object} deps
 * @param {import('./store.js').LcmStore} deps.store
 * @param {(sessionId?: string) => Promise<void>} deps.ensureCaptured
 * @returns {{definitionId: string, name: string, description: string, handler: Function}}
 */
export function buildLcmCommand({ store, ensureCaptured, runMaintenanceTask = undefined }) {
  // Housekeeping goes through the host's single maintenance gate when wired;
  // the worker then owns the write connection and the host event loop stays
  // free. Without a runner (direct tests) the action runs in-process.
  async function maintain(options) {
    if (typeof runMaintenanceTask === 'function') {
      const result = await runMaintenanceTask(options);
      if (!result || typeof result !== 'object') return 'Maintenance returned no result.';
      if (result.ok === false) return result.reason || 'Maintenance failed.';
      return result.text ?? String(result);
    }
    return runMaintenance(store, options);
  }
  return {
    // The brand constructor is a plain passthrough at runtime, so no import from
    // `@deepseek-ai/dsh-commands` is needed (and could not be resolved anyway).
    definitionId: 'openseek-lcm',
    name: 'lcm',
    description: 'Inspect and maintain the Lossless Context Memory archive',
    // Optional discovery metadata: the registry surfaces this hint on the
    // command plane. Every byte after the name — including the separating
    // whitespace — arrives verbatim as `rawInput`, and this command owns that
    // syntax, so the subcommand parser below trims and tokenizes it itself.
    input: { hint: '<subcommand> [args]' },
    handler: async (invocation) => {
      const sessionId = invocation?.agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { kind: 'error', text: 'lcm: this command needs a session.' };
      }
      if (!store.ready) {
        return { kind: 'error', text: 'lcm: the archive is unavailable; see the plugin log for the reason.' };
      }

      const tokens = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean);
      const subcommand = (tokens.shift() ?? 'help').toLowerCase();
      const { flags, positional } = parseArgs(tokens);
      const apply = flags.get('apply') === 'true';

      try {
        await ensureCaptured(sessionId);

        switch (subcommand) {
          case 'help':
            return { kind: 'success', text: HELP };

          case 'status':
            return { kind: 'success', text: renderStatus(store) };

          case 'quick':
            return { kind: 'success', text: renderQuick(store, sessionId) };

          case 'grep': {
            const query = positional.join(' ');
            if (query.length === 0) return { kind: 'error', text: 'Usage: /lcm grep <query> [--scope s] [--limit n]' };
            const input = {
              query,
              sessionId,
              scope: flags.get('scope'),
              limit: numberFlag(flags, 'limit', 5, 1, 20),
            };
            const results =
              typeof store.grepAsync === 'function' ? await store.grepAsync(input) : store.grep(input);
            return { kind: 'success', text: renderHits(results) };
          }

          case 'expand': {
            const first = positional[0];
            // Summary node ids look like lcm-<session>-L<level>-<start>-<end>;
            // anything else is treated as a query.
            const nodeId = first?.startsWith('lcm-') ? first : undefined;
            return {
              kind: 'success',
              text: store.expand({
                sessionId,
                nodeId,
                query: nodeId ? undefined : positional.join(' ') || undefined,
                includeRaw: flags.get('raw') === 'true',
              }),
            };
          }

          case 'describe':
            return { kind: 'success', text: store.describe({ sessionId, scope: positional[0] }) };

          case 'resume':
            return { kind: 'success', text: store.resume(sessionId) };

          case 'lineage': {
            const lineage = store.lineage(sessionId);
            if (!lineage.found) return { kind: 'success', text: `No archived capture for session=${sessionId}.` };
            return {
              kind: 'success',
              text: [
                `session=${lineage.sessionId}`,
                `title=${lineage.title ?? 'n/a'}`,
                `root=${lineage.rootSessionId} depth=${lineage.depth} cwd=${lineage.cwd ?? 'n/a'}`,
                `ancestry=${lineage.ancestry.length} children=${lineage.children.length}`,
                ...lineage.ancestry.map((entry) => `  ancestor depth=${entry.depth ?? '?'} ${entry.sessionId} ${entry.title ?? ''}`),
                ...lineage.children.map((child) => `  child depth=${child.depth} ${child.sessionId} ${child.title ?? ''}`),
              ].join('\n'),
            };
          }

          case 'debug':
            // Deprecated label, not removal. The subcommand still answers, but the feature
            // it reports on — similarity-based automatic recall — is off by default, so a
            // bare "not run" reads like a fault instead of a setting. Say what it means
            // every time, and point at the subcommand that does report something useful.
            return {
              kind: 'success',
              text: [
                'Deprecated: similarity recall is disabled (automaticRetrieval.enabled=false), so there is',
                'normally nothing to diagnose here. Use `/lcm resume` for what survives a compaction; turn',
                'automaticRetrieval on first if you want real telemetry from this subcommand.',
                '',
                store.retrievalDebugFor(sessionId),
              ].join('\n'),
            };

          case 'pin':
            return { kind: 'success', text: store.pinSession({ sessionId, reason: positional.join(' ') || undefined }) };

          case 'unpin':
            return { kind: 'success', text: store.unpinSession({ sessionId }) };

          case 'blobstats':
            return { kind: 'success', text: store.blobStats({ limit: numberFlag(flags, 'limit', 10, 1, 20) }) };

          case 'gc':
            return {
              kind: 'success',
              text: await maintain({
                action: 'gc',
                apply,
                limit: numberFlag(flags, 'limit', 20, 1, 50),
                orphanBlobDays: numberFlag(flags, 'orphanBlobDays', undefined, 0, 3650),
              }),
            };

          case 'compact':
            return {
              kind: 'success',
              text: await maintain({ action: 'compact', apply, limit: numberFlag(flags, 'limit', 50, 1, 50) }),
            };

          case 'doctor':
            return {
              kind: 'success',
              text: await maintain({
                action: 'doctor',
                apply,
                limit: numberFlag(flags, 'limit', 20, 1, 50),
                // `--reindex` forces the rebuild: an upgrade can change how text is
                // indexed without changing a single count, so nothing else notices.
                reindex: flags.get('reindex') === 'true',
                integrity: flags.get('integrity') === 'true',
              }),
            };

          case 'retention': {
            // The policy itself lives in config, but the thresholds are exactly
            // the thing an operator wants to vary for one run, and both
            // `retentionReport` and `retentionPrune` already accept them. Without
            // this, `/lcm retention` could only apply whatever the profile
            // happened to say, which made `apply` a no-op under the shipped
            // defaults -- `retention.staleSessionDays` is disabled there.
            const policy = {};
            for (const key of ['staleSessionDays', 'deletedSessionDays', 'orphanBlobDays']) {
              if (flags.has(key)) policy[key] = numberFlag(flags, key, undefined, 0, 3650);
            }
            const limit = numberFlag(flags, 'limit', 20, 1, 50);
            return {
              kind: 'success',
              text: await maintain(
                apply
                  ? { action: 'retention', apply: true, ...policy, limit }
                  : { action: 'retention-report', ...policy, limit },
              ),
            };
          }

          // Which checkout the running plugin came from. The desktop profile links
          // the repository, so this is a git question rather than a version
          // question -- and the branch is the only reliable answer, because every
          // branch carries the same `version` until a release bumps it.
          case 'source': {
            const branch = positional[0];
            if (branch) return { kind: 'success', text: renderSwitch(await switchSource(branch)) };
            return { kind: 'success', text: renderSource(await readSource()) };
          }

          default:
            return { kind: 'error', text: `Unknown subcommand "${subcommand}".\n\n${HELP}` };
        }
      } catch (error) {
        return { kind: 'error', text: `lcm ${subcommand} failed: ${error?.message ?? error}` };
      }
    },
  };
}

/** Compact multi-line status for the human, in `/lcm status`. */
function renderStatus(store) {
  const stats = store.stats();
  return [
    `archive        ${stats.dbPath}`,
    `schema         v${stats.schemaVersion}   search index: ${stats.indexState ?? (stats.ftsAvailable ? 'available' : 'unavailable')}`,
    `sessions       ${stats.sessionCount} (${stats.rootSessionCount} roots, ${stats.branchedSessionCount} branched, ${stats.pinnedSessionCount} pinned)`,
    `messages       ${stats.messageCount} archived, ${stats.deletedMessageCount} removed`,
    `summaries      ${stats.summaryNodeCount} nodes over ${stats.summaryStateCount} sessions`,
    `artifacts      ${stats.artifactCount} rows, ${stats.artifactBlobCount} blobs (${stats.sharedArtifactBlobCount} shared, ${stats.orphanArtifactBlobCount} orphaned)`,
    `size           ${stats.bytesLabel} (${stats.dbBytes} db + ${stats.walBytes} wal)`,
    `this activation captured ${stats.counters.capturedMessages} messages, ${stats.counters.captureFailures} failure(s)`,
  ].join('\n');
}

/**
 * One screen for the moment after a compaction.
 *
 * Everything here is already produced by another command; the value is in deciding
 * what deserves the one screen. The inventory says whether the archive is healthy,
 * the session block says what this conversation itself holds, and the resume note
 * says where to pick the thread back up -- the three questions a compaction leaves
 * behind.
 */
/**
 * `/lcm quick` — the one command that answers "where were we".
 *
 * The order is the archive's own reading order, and each step is bounded so the
 * answer stays a glance rather than a dump:
 *
 *   1. counters      — is there anything to read at all
 *   2. resume note   — what this session is about, without searching
 *   3. a search      — seeded from the last few messages, because that is the only
 *                      text a person has in hand when they ask "where were we"
 *   4. an expansion  — the original words behind the best node, not a paraphrase
 *
 * The seed is the newest user message rather than every recent message joined:
 * recall uses the same anchor, and a long concatenation makes the OR'd query so
 * broad that everything matches. Identifiers inside it do the work.
 */
function renderQuick(store, sessionId) {
  const resume = String(store.resume(sessionId) ?? '')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, 4)
    .join('\n');

  const recent = typeof store.recentMessages === 'function' ? store.recentMessages(sessionId, 20) : [];
  // The newest user message is usually harness metadata -- a "Time sampled while
  // preparing turn N" wrapper or an injected reminder -- and seeding from that
  // searches for boilerplate, returning other boilerplate. Skip the wrappers and
  // take the newest message a person actually wrote.
  const HARNESS_NOISE = /^(time sampled while preparing|\[lcm:|<system-reminder>|<goal_|you are an ai agent)/i;
  const spoken = recent.filter((row) => row.role === 'user' && !HARNESS_NOISE.test(String(row.text ?? '').trim()));
  const anchor = spoken[spoken.length - 1] ?? recent[recent.length - 1];
  const query = String(anchor?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

  const sections = [
    renderStatus(store),
    '',
    'resume note',
    resume || '(none yet -- it is written once the archive holds enough of this session)',
  ];

  let expandable;
  if (query.length === 0) {
    sections.push('', 'search', '  (no archived messages yet — nothing to seed from)');
  } else {
    const hits = store.grep({ query, sessionId, scope: 'session', limit: 3 });
    const rows = Array.isArray(hits) ? hits : [];
    sections.push('', `search (seeded from the last ${recent.length} messages)`, `  query: ${truncate(query, 120)}`);
    if (rows.length === 0) {
      sections.push(`  ${typeof hits === 'string' ? hits : 'no archived matches'}`);
    } else {
      for (const row of rows) {
        const score = Math.round(row.score ?? 0);
        const via = row.via === 'semantic' ? ' via=semantic' : row.via === 'artifact-body' ? ' via=artifact-body' : '';
        sections.push(`  [${row.type}] id=${row.id} score=${score}${via} ${truncate(collapseWhitespace(String(row.snippet ?? '')), 110)}`);
      }
      // Only a summary node can be expanded; a message hit is already the original.
      expandable = rows.find((row) => String(row.id ?? '').startsWith('lcm-'));
    }
  }

  if (expandable) {
    const expanded = store.expand({ sessionId, nodeId: expandable.id, includeRaw: false });
    if (typeof expanded === 'string' && expanded.trim().length > 0) {
      sections.push('', `expand ${expandable.id}`, ...expanded.split('\n').slice(0, 14).map((line) => `  ${line}`));
    }
  }

  sections.push('', 'deeper: /lcm expand <nodeID|query> · /lcm grep <query> --scope s · /lcm resume');
  return sections.join('\n');
}
