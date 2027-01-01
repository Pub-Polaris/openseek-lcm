/**
 * Read-only facts the settings page needs: where the archive lives and which
 * effective switches are on. Kept out of the route so the Host entry stays within
 * the single-file line budget and the snapshot can be reused by another surface.
 *
 * @module settings-snapshot
 */

import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { resolveHomeDir } from './config.js';
import { readMeta } from './db.js';

function bytesOf(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function normalizeDir(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  const absolute = resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/**
 * @param {{store?: object, storeError?: unknown, resolved: object, homeDir?: string}} input
 */
export function readSettingsSnapshot({ store, storeError, resolved, homeDir }) {
  const archivePath = store?.dbPath ?? join(resolved.storeDir, 'lcm.db');
  const dbBytes = bytesOf(archivePath);
  const walBytes = bytesOf(`${archivePath}-wal`);
  const shmBytes = bytesOf(`${archivePath}-shm`);
  const runtimeHome = homeDir ?? resolveHomeDir();
  const defaultDir = runtimeHome ? join(runtimeHome, 'storages', 'dsh-plugin-lcm') : undefined;
  const live = !storeError && store?.db;
  const schemaVersion = live ? Number(readMeta(store.db, 'schema_version')) : NaN;
  const indexVersion = live ? Number(readMeta(store.db, 'search_index_version')) : NaN;
  const retention = resolved.retention ?? {};

  return {
    archive: {
      dir: resolved.storeDir,
      path: archivePath,
      isDefault:
        defaultDir !== undefined && normalizeDir(resolved.storeDir) === normalizeDir(defaultDir),
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: dbBytes + walBytes + shmBytes,
      schemaVersion: Number.isFinite(schemaVersion) ? schemaVersion : undefined,
      searchIndexVersion: Number.isFinite(indexVersion) ? indexVersion : undefined,
      openError: storeError ? String(storeError?.message ?? storeError) : undefined,
    },
    config: {
      captureEnabled: resolved.capture?.enabled !== false,
      toolsEnabled: resolved.tools?.enabled !== false,
      automaticRetrieval: resolved.automaticRetrieval?.enabled === true,
      grepScope: resolved.scopeDefaults?.grep ?? 'session',
      artifactFallback: resolved.search?.artifactFallback ?? 'auto',
      staleSessionDays: Number.isFinite(retention.staleSessionDays) ? retention.staleSessionDays : null,
      deletedSessionDays: Number.isFinite(retention.deletedSessionDays) ? retention.deletedSessionDays : null,
      orphanBlobDays: Number.isFinite(retention.orphanBlobDays) ? retention.orphanBlobDays : null,
    },
  };
}
