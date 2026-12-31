/**
 * The capture loop: buffer live session events, flush them into the archive on a
 * short delay, and make sure a session's log is covered when a tool or the recall
 * hook needs it.
 *
 * Extracted from `apply()` unchanged. It owns its own buffer and timer so the set
 * of sessions waiting to be written has exactly one owner; the host wiring (which
 * events subscribe, when to stop) stays in index.js.
 *
 * @module lifecycle/capture
 */

import { safeRead } from '../host.js';

/**
 * @param {{ctx: object, store: object, logger: object, noteFailure: Function,
 *   summaryRebuildIntervalMs?: number, isPaused?: () => boolean}} input
 */
export function createCaptureLoop({ ctx, store, logger, noteFailure, summaryRebuildIntervalMs = 60_000, isPaused = () => false }) {
  /** Sessions whose live events are buffered but not yet archived. */
  const pending = new Map();
  let flushTimer;

  /** Record one live event; the flush timer drains the buffer. */
  function absorb(session, event) {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || !event) return;
    const entry = pending.get(sessionId);
    if (entry) {
      entry.header = session.header;
      entry.events.push(event);
    } else {
      pending.set(sessionId, { header: session.header, events: [event] });
    }
    scheduleFlush();
  }

  /** Clear the timer and drain whatever is buffered (used on unload). */
  function stop() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    try {
      flushPending();
    } catch {
      // Nothing more can be done during unload.
    }
  }


  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      flushPending();
    }, 1500);
    // A pending archive write must never hold the host process open.
    flushTimer.unref?.();
  };

  /**
   * Last summary rebuild per session.
   *
   * Summaries are derived, and rebuilding them re-reads every archived message,
   * so this is throttled: capture stays cheap and the tree still converges
   * within a minute instead of only when someone calls `lcm_expand`.
   */
  const lastSummaryBuild = new Map();

  const maybeBuildSummaries = (sessionId) => {
    const now = Date.now();
    if (now - (lastSummaryBuild.get(sessionId) ?? 0) < SUMMARY_REBUILD_INTERVAL_MS) return;
    lastSummaryBuild.set(sessionId, now);
    try {
      store.buildSummaries(sessionId);
    } catch (error) {
      noteFailure(`summary rebuild ${sessionId}`, error);
    }
  };

  /** Drain the buffered live events into the archive. */
  function flushPending() {
    if (!store.ready || pending.size === 0) return;
    // A maintenance worker owns the writer while it runs (VACUUM, retention,
    // rebuild). Keep events in the in-memory buffer and retry shortly; dropping
    // them or writing concurrently would be worse than waiting a second.
    if (isPaused()) {
      scheduleFlush();
      return;
    }
    for (const [sessionId, entry] of pending) {
      pending.delete(sessionId);
      if (entry.events.length === 0) continue;
      try {
        const { captured } = store.capture(entry.header, entry.events);
        if (captured > 0) maybeBuildSummaries(sessionId);
      } catch (error) {
        noteFailure(`capture ${sessionId}`, error);
      }
    }
  }

  const liveSessionOf = (sessionId) => safeRead(() => ctx.agents.get(sessionId)?.session);

  /**
   * Make sure the archive covers a session.
   *
   * The fast path compares the live session's event count with the archived
   * watermark; the slow path re-reads the log through `ctx.sessionQuery`, which
   * also covers cold (not-yet-loaded) sessions and repairs any gap left by a
   * plugin reload.
   *
   * @param {string} [sessionId] omit to cover every live session
   */
  async function ensureCaptured(sessionId) {
    if (!store.ready) return;
    if (isPaused()) {
      scheduleFlush();
      return;
    }
    flushPending();

    if (!sessionId) {
      const live = safeRead(() => ctx.agents.list()) ?? [];
      for (const agent of live) {
        const id = agent?.session?.id;
        if (typeof id === 'string') await ensureCaptured(id);
      }
      return;
    }

    const live = liveSessionOf(sessionId);
    const liveSeq = Number.isFinite(live?.seq) ? live.seq : undefined;
    if (liveSeq !== undefined && liveSeq - 1 <= store.watermark(sessionId)) return;

    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId);
      const header = snapshot?.session ?? live?.header;
      if (header && Array.isArray(snapshot?.events) && snapshot.events.length > 0) {
        store.capture(header, snapshot.events);
      } else if (header) {
        store.upsertSession(header);
      }
    } catch (error) {
      // A session that has never been persisted yet cannot be read; that is
      // normal for a brand-new session, so report it only at debug level.
      logger.debug?.(`[lcm] could not read session ${sessionId}: ${error?.message ?? error}`);
    }
  }
  const SUMMARY_REBUILD_INTERVAL_MS = summaryRebuildIntervalMs;

  return { absorb, ensureCaptured, flushPending, stop };
}
