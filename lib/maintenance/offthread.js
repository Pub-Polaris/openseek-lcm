/**
 * Run a maintenance action off the host's event loop.
 *
 * The settings page used to call `runMaintenance` synchronously inside the HTTP
 * handler: `compact` runs VACUUM, and on a hundreds-of-megabytes archive that
 * stalls the event loop -- conversations and the UI freeze until it finishes.
 * One worker thread per action keeps the host responsive; the response carries
 * the same text the synchronous call used to return.
 *
 * @module maintenance/offthread
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'worker.js');
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/**
 * @param {{config: object, action: string, apply: boolean, timeoutMs?: number,
 *   limit?: number, orphanBlobDays?: number, integrity?: boolean, vacuum?: boolean,
 *   sessionID?: string, reindex?: boolean}} input
 * @returns {Promise<{ok: true, text: string} | {ok: false, reason: string}>}
 */
export function runMaintenanceOffThread({ config, action, apply, timeoutMs = DEFAULT_TIMEOUT_MS, ...extras }) {
  // Forward only plain options the worker action understands. Keeping an explicit
  // list stops an internal field (timeoutMs, callbacks) from reaching workerData.
  const options = {};
  for (const key of [
    'limit',
    'orphanBlobDays',
    'staleSessionDays',
    'deletedSessionDays',
    'integrity',
    'vacuum',
    'sessionID',
    'reindex',
    'scopeSessionIds',
    'drain',
  ]) {
    if (extras[key] !== undefined) options[key] = extras[key];
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    // Workers inherit `process.execArgv`. When the host was itself started through
    // stdin (`node --input-type=module -`), that flag is rejected by the worker
    // before it loads anything. Drop it; everything else stays.
    const execArgv = [];
    for (let index = 0; index < process.execArgv.length; index += 1) {
      const arg = process.execArgv[index];
      if (arg.startsWith('--input-type')) {
        if (!arg.includes('=')) index += 1;
        continue;
      }
      execArgv.push(arg);
    }
    const worker = new Worker(WORKER_FILE, { workerData: { config, action, apply, options }, execArgv });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(value);
    };
    timer = setTimeout(() => finish({ ok: false, reason: `maintenance timed out after ${timeoutMs} ms` }), timeoutMs);
    timer.unref?.();
    worker.once('message', (message) => finish(message ?? { ok: false, reason: 'worker sent no result' }));
    worker.once('error', (error) => finish({ ok: false, reason: String(error?.message ?? error) }));
    worker.once('exit', (code) => {
      if (code !== 0) finish({ ok: false, reason: `maintenance worker exited with code ${code}` });
    });
  });
}
