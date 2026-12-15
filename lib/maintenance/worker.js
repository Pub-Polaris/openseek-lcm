/**
 * Runs one maintenance action on its own thread.
 *
 * `compact` executes VACUUM, which on a large archive can take seconds to tens of
 * seconds. Doing that on the host's event loop froze every conversation and the
 * UI for the duration. The worker opens its own connection to the same archive
 * (WAL tolerates a second connection) and reports one message back.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { LcmStore } from '../store.js';
import { runMaintenance } from '../maintenance.js';

const { config, action, apply } = workerData ?? {};

try {
  const store = new LcmStore({ config, logger: null });
  store.init();
  try {
    const text = runMaintenance(store, { action, apply });
    parentPort.postMessage({ ok: true, text });
  } finally {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
} catch (error) {
  parentPort.postMessage({ ok: false, reason: String(error?.message ?? error) });
}
