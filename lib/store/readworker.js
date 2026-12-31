/**
 * Worker side of the fallback reader: owns one read-only SQLite connection and
 * answers scan requests. See readpool.js for why these two scans live here.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(workerData.dbPath, { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout = 15000');
} catch {
  // A read-only connection may refuse the pragma; reads still work.
}

const escapeLike = (value) => String(value).replace(/[\\%_]/g, (char) => `\\${char}`);

parentPort.on('message', (message) => {
  try {
    const { id, kind, term, sessionIds } = message ?? {};
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
      parentPort.postMessage({ id, ok: true, rows: [] });
      return;
    }
    const placeholders = sessionIds.map(() => '?').join(', ');
    const pattern = `%${escapeLike(term)}%`;
    let rows;
    if (kind === 'body') {
      rows = db
        .prepare(
          `SELECT a.artifact_id, a.session_id, a.message_id, a.artifact_kind, a.created_at,
                  m.role AS role, b.content_text AS body
             FROM artifact_blobs b
             JOIN artifacts a ON a.content_hash = b.content_hash
             JOIN messages m ON m.message_id = a.message_id
            WHERE b.content_text LIKE ? ESCAPE '\\'
              AND a.session_id IN (${placeholders})
            ORDER BY a.created_at DESC, a.artifact_id
            LIMIT 50`,
        )
        .all(pattern, ...sessionIds);
    } else if (kind === 'messages') {
      rows = db
        .prepare(
          `SELECT message_id, session_id, role, created_at, text
             FROM messages
            WHERE session_id IN (${placeholders})
              AND deleted_at IS NULL
              AND text LIKE ? ESCAPE '\\'
            ORDER BY created_at DESC, message_id
            LIMIT 120`,
        )
        .all(...sessionIds, pattern);
    } else {
      throw new Error(`unknown scan kind: ${String(kind)}`);
    }
    parentPort.postMessage({ id, ok: true, rows: rows.map((row) => ({ ...row })) });
  } catch (error) {
    parentPort.postMessage({ id: message?.id, ok: false, reason: String(error?.message ?? error) });
  }
});
