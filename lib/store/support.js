/**
 * Module-scope helpers shared by the store and its responsibility modules.
 *
 * These were moved out of `store.js` unchanged when it was split: every method group
 * needs them, and a copy in each file would drift. `worktreeKeyOf` carries its
 * RESERVED block with it -- the note about a future per-conversation layout belongs
 * next to the function it would replace.
 *
 * @module store/support
 */
/** `undefined` is not bindable in node:sqlite; SQL NULL is. */
export function nz(value) {
  return value === undefined ? null : value;
}

/**
 * The path a tool call's arguments name, if any.
 *
 * DSH tool calls carry their arguments as JSON; `read`/`view`-style tools name the
 * file with one of a few common keys. Returns undefined rather than guessing: a
 * wrong path would make the archive point at an unrelated file.
 */
export function filePathOfArguments(args) {
  let parsed = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  for (const key of ['path', 'file_path', 'filePath', 'filename']) {
    const value = parsed[key];
    if (typeof value === 'string' && value.length > 0 && value.length < 1024) return value;
  }
  return undefined;
}

export function int(bool) {
  return bool ? 1 : 0;
}

/** Normalize a directory into a comparison key (the Harness analogue of a git worktree). */
export function worktreeKeyOf(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null;
  return cwd.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

// ---------------------------------------------------------------------------
// RESERVED FOR: one directory per conversation.
//
// See "Reserved: one directory per conversation" in README.md. Upstream has been
// asked (deepseek-ai/deepseek-harness discussion #9713) to let a conversation
// work in its own subdirectory of a shared workspace:
//
//     Workspace/                  <- registered workspace, shared
//     ├── AGENTS.md               <- one shared instruction file
//     ├── share_smoke.py          <- shared assets every conversation reads
//     └── _sessions/
//         ├── <conversation A>/   <- that conversation's cwd
//         └── <conversation B>/
//
// If that layout lands, every conversation gets a *distinct* cwd, and this
// function starts returning a distinct key per conversation. `worktree` scope
// then stops meaning anything useful: it resolves to exactly one session -- the
// current one -- and the rung between `session` and `all` in the scope ladder
// silently disappears. Nothing errors; recall just gets quietly narrower.
//
// The adaptation is to key on the *enclosing shared workspace* instead of the
// literal cwd -- the same move that lets one shared `AGENTS.md` reach every
// conversation. Where that root comes from is deliberately left open, because it
// depends on what upstream settles on (a `session.header` field, a registry
// lookup, or a caller-supplied value). Three call sites consume the key:
// `upsertSession` writes it, `resolveScope` reads it for `worktree`, and
// `stats()` counts distinct values for `worktreeCount`.
//
// Enable by replacing the body above with the call below, and giving
// `workspaceKeyOf` a real source of workspace roots:
//
// function worktreeKeyOf(cwd) {
//   return workspaceKeyOf(cwd, knownWorkspaceRoots);
// }
//
// /** Key a session cwd by the shared workspace that contains it. */
// function workspaceKeyOf(cwd, roots) {
//   if (typeof cwd !== 'string' || cwd.length === 0) return null;
//   const normalized = cwd.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
//   // Longest enclosing registered workspace wins. `_sessions/<conversation>` is
//   // not itself a registered workspace, so the match is the shared root above
//   // it -- which is exactly the directory holding the shared AGENTS.md.
//   let best = null;
//   for (const root of roots ?? []) {
//     if (normalized === root || normalized.startsWith(root + '/')) {
//       if (best === null || root.length > best.length) best = root;
//     }
//   }
//   // No enclosing workspace -- a session opened in some unrelated folder. Keep
//   // the cwd-as-key behaviour rather than collapsing every such session into
//   // one bucket.
//   return best ?? normalized;
// }
//
// Do not enable this before the layout exists upstream. Under today's
// one-workspace-per-cwd model it would merge every session sharing a workspace
// into a single `worktree` scope, which is the opposite of what the scope is
// for.
// ---------------------------------------------------------------------------

/**
 * The fields of a compaction payload that anything actually reads.
 *
 * `compaction/summary` carries the whole compaction report -- a `summary` body
 * plus the shadowed span -- and live archives measured that payload at 96% of
 * all event bytes (214,044 of 223,651 chars). Only three fields are consumed:
 * `LcmStore.latestCompaction` reads them to build the deterministic pointer, and
 * the resume note is derived from archived messages instead. Storing the raw
 * event meant the archive paid for a report no code path ever read back.
 */
export const COMPACTION_SPAN_FIELDS = ['shadowedRange', 'shadowedSeqs', 'shadowedTokenCount'];

/**
 * The JSON actually persisted for one notable event.
 *
 * A compaction event keeps only its span fields. Everything else stays verbatim:
 * the other notable types are small, and truncating an unknown future payload
 * would silently lose information the plugin cannot yet name.
 */
export function eventPayloadJson(type, data) {
  const source = data && typeof data === 'object' ? data : {};
  if (type !== 'compaction/summary' && type !== 'compaction/end') return JSON.stringify(source);
  const span = {};
  for (const field of COMPACTION_SPAN_FIELDS) {
    if (source[field] !== undefined) span[field] = source[field];
  }
  return JSON.stringify(span);
}
