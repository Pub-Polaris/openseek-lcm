/**
 * The single maintenance gate.
 *
 * Every surface that writes maintenance (the settings route, /lcm subcommands,
 * the lcm_* tools) goes through one gate so two expensive jobs cannot run at
 * once and a VACUUM/rebuild never races the capture writer. While a job is
 * active, `isBusy()` is true and the capture loop defers its flush; the job's
 * promise is awaited by whichever caller asked for it (the worker itself keeps
 * the host event loop free).
 *
 * The gate is deliberately tiny and takes the runner as an argument so tests can
 * exercise exclusivity, failure and release without spawning processes.
 *
 * @module maintenance/gate
 */

/**
 * @param {(input: object) => Promise<{ok: boolean, text?: string, reason?: string}>} runner
 */
export function createMaintenanceGate(runner) {
  let active = null;
  const listeners = new Set();

  function notify() {
    for (const listener of listeners) {
      try {
        listener(active?.action ?? null);
      } catch {
        // A status listener must never break the gate.
      }
    }
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /**
   * Run one maintenance action. A second concurrent call is answered with a
   * busy result immediately instead of being queued behind an unknown long job.
   *
   * @param {object} input {action, apply, ...extras}
   * @returns {Promise<{ok: boolean, text?: string, reason?: string, busy?: boolean}>}
   */
  async function run(input) {
    if (active) {
      return { ok: false, busy: true, reason: `maintenance already running: ${active.action}` };
    }
    const record = { action: String(input?.action ?? '') };
    active = record;
    notify();
    try {
      const result = await runner(input);
      if (!result || typeof result !== 'object') return { ok: false, reason: 'maintenance returned no result' };
      return result;
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    } finally {
      if (active === record) {
        active = null;
        notify();
      }
    }
  }

  return {
    run,
    isBusy: () => active !== null,
    current: () => active?.action,
    onChange,
  };
}
