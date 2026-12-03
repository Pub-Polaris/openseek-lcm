/**
 * Host-facing helpers: logging, safe reads, JSON bodies, and the failure guard.
 *
 * These do not know about the archive; they exist so `index.js` and the lifecycle
 * modules share one implementation of each instead of two drifting copies.
 *
 * @module host
 */

/** Read a small JSON request body; anything larger is not our payload. */
export async function readJsonBody(request, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text.length === 0 ? undefined : JSON.parse(text);
}
/** `ctx.logger` is a function; calling it yields the Logger. */
export function deriveLogger(ctx) {
  try {
    const logger = ctx.logger ? ctx.logger('lcm') : undefined;
    if (logger && typeof logger.error === 'function') return logger;
  } catch {
    // Fall through to the console.
  }
  return console;
}
/** Read a possibly-undeclared Cordis context property without throwing. */
export function safeRead(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}
/**
 * Build the hook-failure recorder for one activation.
 *
 * This is called from `catch` blocks, so it must never become the failure: a
 * logger that throws -- or a store whose counters object is missing -- would
 * otherwise propagate out of the catch and take down the turn the catch exists
 * to protect. Every statement therefore sits inside its own guard, including
 * deriving the message, because the caller's error value is untrusted.
 *
 * Exported so the guard can be exercised against a deliberately hostile logger
 * without having to break an archive to reach it.
 *
 * @param {object} options
 * @param {() => object} options.getLogger returns the logger to report through
 * @param {() => object} options.getStore returns the store whose counter to bump
 * @param {Array<object>} options.failures bounded failure buffer
 * @returns {(operation: string, error: unknown) => void}
 */
export function makeNoteFailure({ getLogger, getStore, failures }) {
  return function noteFailure(operation, error) {
    let message;
    try {
      message = error?.message ?? String(error);
      failures.push({ operation, message, at: Date.now() });
      if (failures.length > 20) failures.splice(0, failures.length - 20);
    } catch {
      // A missing failure buffer, or an error whose string form throws, must
      // not stop the report.
    }
    try {
      getStore().counters.captureFailures += 1;
    } catch {
      // A missing counter object must not stop the report.
    }
    try {
      getLogger().warn?.(`[lcm] ${operation} failed; continuing${message ? `: ${message}` : ''}`);
    } catch {
      // A throwing logger is the exact case this guard exists for.
    }
  };
}
