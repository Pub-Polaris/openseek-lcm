/**
 * A persistent read-only worker for the fallback scans that are too expensive
 * for the host event loop.
 *
 * The indexed FTS paths answer in 0.1-8 ms and stay on the main thread. The two
 * LIKE scans do not: on the 1.09 GiB archive a message scan takes ~0.4 s and an
 * artifact-body scan ~0.65 s. They run here, on a separate connection opened
 * readOnly, and the host only waits on a promise.
 *
 * @module store/readpool
 */
import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'readworker.js');
const DEFAULT_TIMEOUT_MS = 15_000;

function execArgvWithoutInputType() {
  const execArgv = [];
  for (let index = 0; index < process.execArgv.length; index += 1) {
    const arg = process.execArgv[index];
    if (arg.startsWith('--input-type')) {
      if (!arg.includes('=')) index += 1;
      continue;
    }
    execArgv.push(arg);
  }
  return execArgv;
}

export class FallbackReader {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.worker = undefined;
    this.pending = new Map();
    this.nextId = 1;
  }

  spawn() {
    const worker = new Worker(WORKER_FILE, {
      workerData: { dbPath: this.dbPath },
      execArgv: execArgvWithoutInputType(),
    });
    worker.on('message', (message) => {
      const entry = this.pending.get(message?.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(Array.isArray(message.rows) ? message.rows : []);
      else entry.reject(new Error(message.reason || 'read worker failed'));
    });
    const die = (error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
      this.pending.clear();
    };
    worker.on('error', (error) => die(error));
    worker.on('exit', (code) => die(new Error(`read worker exited (code ${code})`)));
    this.worker = worker;
  }

  /**
   * One scan. kind is 'body' (artifact_blobs) or 'messages' (messages.text).
   * @returns {Promise<Array<object>>}
   */
  scan({ kind, term, sessionIds }) {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) return Promise.resolve([]);
    if (!this.worker) this.spawn();
    const worker = this.worker;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        if (this.worker === worker) this.worker = undefined;
        try { worker.terminate(); } catch { /* already gone */ }
        reject(new Error(`read worker timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ id, kind, term, sessionIds });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    const worker = this.worker;
    this.worker = undefined;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('read worker closed'));
    }
    this.pending.clear();
    try { worker?.terminate(); } catch { /* already gone */ }
  }
}
