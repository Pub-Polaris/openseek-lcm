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
import { INDEX_VERSION } from '../text.js';

const { config, action, apply, options } = workerData ?? {};

try {
  const store = new LcmStore({ config, logger: null });
  store.init();
  try {
    if (action === 'ensure-index') {
      // Opening the store in this worker already performs the rebuild when the
      // recorded rule version is stale (init's default path). Report success only
      // when the index is really usable; a swallowed rebuild failure leaves the
      // marker behind and ftsAvailable false.
      if (store.ftsAvailable === false || store.searchIndexNeeded()) {
        parentPort.postMessage({ ok: false, reason: 'index rebuild failed in worker; marker left for the next start' });
      } else {
        const rows = store.get('SELECT COUNT(*) AS n FROM message_fts')?.n ?? 0;
        parentPort.postMessage({ ok: true, text: `index_version=${INDEX_VERSION} message_fts_rows=${rows}` });
      }
    } else {
      const text = runMaintenance(store, { ...(options ?? {}), action, apply });
      parentPort.postMessage({ ok: true, text });
    }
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
