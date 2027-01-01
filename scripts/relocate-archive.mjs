#!/usr/bin/env node
/**
 * Relocate the LCM archive to another local directory / drive.
 *
 * This is the productized version of the one-off migration from 2026-11-29.
 * It copies a consistent snapshot with SQLite's online backup API, verifies
 * the copy, and (with --apply and --config) points the profile's lcm row at
 * the new directory. The source database is never deleted.
 *
 * Usage:
 *   node scripts/relocate-archive.mjs --from <dir> --to <dir>
 *   node scripts/relocate-archive.mjs --from <dir> --to <dir> --apply \
 *        --config <cordis.patch.yml> [--online]
 *
 *   --from       archive directory containing lcm.db (default: storeDir in --config,
 *                else <DSH_HOME>/storages/dsh-plugin-lcm)
 *   --to         destination directory (must be a local path, another directory)
 *   --config     profile overlay (cordis.patch.yml) whose lcm row gets storeDir
 *   --apply      actually copy (and rewrite the config when --config is given);
 *                without it this is a dry run that only validates and reports
 *   --online     take a consistent snapshot while DSH may still be writing; the
 *                offline default refuses a non-empty lcm.db-wal
 *   --force      replace an existing lcm.db in the destination directory
 *
 * By DSH
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertLocalStoreDir } from '../lib/config.js';
import { INDEX_VERSION } from '../lib/text.js';

export const DB_NAME = 'lcm.db';
const COUNT_TABLES = ['sessions', 'messages', 'summary_nodes', 'artifacts', 'artifact_blobs', 'events'];
const OVERLAY_HEAD = /^- id: lcm\s*$/;
const NEXT_ROW = /^- /;

export class RelocateError extends Error {}

function fail(message) {
  throw new RelocateError(message);
}

export function parseRelocateArgs(argv) {
  const out = { from: undefined, to: undefined, config: undefined, apply: false, online: false, force: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') { out.help = true; continue; }
    const eq = token.indexOf('=');
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) fail(`${name} needs a value`);
      index += 1;
      return value;
    };
    switch (name) {
      case '--from': out.from = take(); break;
      case '--to': out.to = take(); break;
      case '--config': out.config = take(); break;
      case '--apply': out.apply = true; break;
      case '--online': out.online = true; break;
      case '--force': out.force = true; break;
      default: fail(`unknown argument: ${token}`);
    }
  }
  return out;
}

/** Read storeDir from the `- id: lcm` row of an overlay text, without editing it. */
export function readOverlayStoreDir(text) {
  if (typeof text !== 'string') return undefined;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => OVERLAY_HEAD.test(line));
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && !NEXT_ROW.test(lines[end])) end += 1;
  for (const line of lines.slice(start, end)) {
    const match = /^\s+storeDir:\s*(.+?)\s*$/.exec(line);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

/**
 * Replace (or insert) storeDir inside the `- id: lcm` row of an overlay text.
 * Pure: returns the new text. Keeps LF and refuses a BOM.
 *
 * @returns {{text: string, replaced: boolean}}
 */
export function rewriteOverlayStoreDir(rawText, targetDir) {
  if (typeof rawText !== 'string') fail('overlay is not text');
  if (rawText.charCodeAt(0) === 0xfeff) fail('overlay starts with a BOM; refusing to rewrite it');
  const normalized = String(targetDir).replace(/\\/g, '/');
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => OVERLAY_HEAD.test(line));
  if (start === -1) fail('no `- id: lcm` row found in the profile overlay');
  let end = start + 1;
  while (end < lines.length && !NEXT_ROW.test(lines[end])) end += 1;
  const block = lines.slice(start, end);
  const nextBlock = [];
  let replaced = false;
  for (const line of block) {
    const match = /^(\s+)storeDir:\s*(.*)$/.exec(line);
    if (!match) { nextBlock.push(line); continue; }
    if (replaced) fail('the lcm row has more than one storeDir');
    nextBlock.push(`${match[1]}storeDir: '${normalized}'`);
    replaced = true;
  }
  if (!replaced) {
    const configIndex = nextBlock.findIndex((line) => /^\s{2}config:\s*$/.test(line));
    if (configIndex === -1) {
      nextBlock.splice(1, 0, '  config:', `    storeDir: '${normalized}'`);
    } else {
      const indent = /^(\s*)config:/.exec(nextBlock[configIndex])[1];
      nextBlock.splice(configIndex + 1, 0, `${' '.repeat(indent.length + 2)}storeDir: '${normalized}'`);
    }
  }
  const nextLines = [...lines.slice(0, start), ...nextBlock, ...lines.slice(end)];
  let text = nextLines.join('\n');
  if (!text.endsWith('\n')) text += '\n';
  return { text, replaced };
}

function sameDir(a, b) {
  const norm = (value) => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function inside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function freeBytes(dir) {
  try {
    const stats = statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

function tableCounts(db) {
  const counts = {};
  for (const table of COUNT_TABLES) {
    try { counts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n); }
    catch { counts[table] = undefined; }
  }
  return counts;
}

export function readArchiveMeta(db) {
  const meta = {};
  try {
    for (const row of db.prepare('SELECT key, value FROM meta').all()) meta[String(row.key)] = String(row.value);
  } catch { /* older archives may not have the meta table */ }
  return meta;
}

function defaultFromDir() {
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
  return path.join(home, 'storages', 'dsh-plugin-lcm');
}

/**
 * Validate, copy, verify and optionally switch the config.
 *
 * @param {object} options
 * @param {string} [options.from]
 * @param {string} options.to
 * @param {string} [options.config]
 * @param {boolean} [options.apply]
 * @param {boolean} [options.online]
 * @param {boolean} [options.force]
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<object>} result summary
 */
export async function relocateArchive(options) {
  const log = options.log ?? (() => {});
  const apply = options.apply === true;
  const online = options.online === true;
  const force = options.force === true;

  let configText;
  const configPath = options.config ? path.resolve(options.config) : undefined;
  if (configPath !== undefined) {
    if (!existsSync(configPath)) fail(`config file not found: ${configPath}`);
    configText = readFileSync(configPath, 'utf8');
  }

  // Validate the raw input, before `path.resolve`: on POSIX a leading `//` is
  // collapsed to `/`, which would let a UNC-shaped destination bypass the
  // `assertLocalStoreDir` refusal below. Windows keeps the double slash, so only
  // the Linux CI run exposed the inconsistency.
  const checkRawLocal = (label, value) => {
    try {
      assertLocalStoreDir(value);
    } catch (error) {
      fail(`${label}: ${error.message}`);
    }
  };
  if (options.from) checkRawLocal('source', options.from);
  let fromDir = options.from ? path.resolve(options.from) : undefined;
  if (!fromDir) {
    const configured = configText !== undefined ? readOverlayStoreDir(configText) : undefined;
    if (configured) {
      checkRawLocal('source', configured);
      fromDir = path.resolve(configured);
    } else if (configText === undefined) fromDir = defaultFromDir();
    else fail('--from is required when the overlay has no storeDir for the lcm row');
  }
  if (!options.to) fail('--to is required');
  checkRawLocal('destination', options.to);
  const toDir = path.resolve(options.to);

  for (const [label, dir] of [['source', fromDir], ['destination', toDir]]) {
    try { assertLocalStoreDir(dir); } catch (error) { fail(`${label}: ${error.message}`); }
    if (!path.isAbsolute(dir)) fail(`${label} must be an absolute path: ${dir}`);
    const drive = dir.slice(0, 2);
    if (/^[A-Za-z]:$/.test(drive) && !existsSync(`${drive}\\`) && !existsSync(`${drive}/`)) fail(`${label} drive does not exist: ${drive}`);
  }
  if (sameDir(fromDir, toDir)) fail('source and destination are the same directory');
  if (inside(fromDir, toDir) || inside(toDir, fromDir)) fail('source and destination must not contain each other');

  if (configPath !== undefined) {
    // Computed before any copy so an unrecognised overlay fails early.
    rewriteOverlayStoreDir(configText, toDir);
  }

  const srcDb = path.join(fromDir, DB_NAME);
  if (!existsSync(srcDb)) fail(`source database not found: ${srcDb}`);
  const srcSize = statSync(srcDb).size;
  if (srcSize === 0) fail(`source database is empty: ${srcDb}`);

  const wal = `${srcDb}-wal`;
  const walBytes = existsSync(wal) ? statSync(wal).size : 0;
  if (!online && walBytes > 0) {
    fail(
      `source has a non-empty ${path.basename(wal)} (${walBytes} bytes): DSH is still running or did not close cleanly. ` +
      'Exit DSH and retry, or use --online for a consistent snapshot.',
    );
  }

  const dstDb = path.join(toDir, DB_NAME);
  if (existsSync(dstDb) && !force) fail(`destination already has ${DB_NAME}: ${dstDb} (use --force to replace it)`);

  const parent = path.dirname(toDir);
  const available = freeBytes(existsSync(parent) ? parent : toDir);
  if (available !== undefined) {
    const needed = Math.ceil(srcSize * 1.1);
    if (available < needed) fail(`not enough free space at ${parent}: need ~${needed} bytes, have ${available}`);
  }

  log(`source      ${fromDir} (${srcSize} bytes)`);
  log(`destination ${toDir}`);
  log(`mode        ${online ? 'online snapshot' : 'offline copy'}${apply ? ', apply' : ', dry run'}`);

  if (!apply) {
    return { ok: true, dryRun: true, from: fromDir, to: toDir, sourceBytes: srcSize, walBytes, config: configPath };
  }

  mkdirSync(toDir, { recursive: true });
  const tmp = path.join(toDir, `${DB_NAME}.tmp-${process.pid}`);
  for (const sidecar of [tmp, `${tmp}-wal`, `${tmp}-shm`]) rmSync(sidecar, { force: true });

  // Consistent snapshot: SQLite's backup API reads a transaction view, so WAL
  // content is included and a live writer cannot tear the copy.
  let src;
  try {
    src = new DatabaseSync(srcDb, { readOnly: true });
    await sqliteBackup(src, tmp);
  } catch (error) {
    rmSync(tmp, { force: true });
    fail(`backup failed: ${error?.message ?? error}`);
  } finally {
    try { src?.close(); } catch { /* already closed */ }
  }

  // Fold any WAL from the backup into the file and make it self-contained.
  try {
    const fix = new DatabaseSync(tmp);
    fix.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    fix.exec('PRAGMA journal_mode = DELETE');
    fix.close();
  } catch (error) {
    rmSync(tmp, { force: true });
    fail(`could not finalize the copy: ${error?.message ?? error}`);
  }
  for (const sidecar of [`${tmp}-wal`, `${tmp}-shm`]) rmSync(sidecar, { force: true });

  let target;
  try {
    target = new DatabaseSync(tmp, { readOnly: true });
    const integrity = target.prepare('PRAGMA integrity_check').get();
    const value = integrity ? Object.values(integrity)[0] : undefined;
    if (value !== 'ok') fail(`integrity_check failed on the copy: ${JSON.stringify(integrity)}`);
    const counts = tableCounts(target);
    const meta = readArchiveMeta(target);
    if (counts.messages === undefined || counts.sessions === undefined) fail('the copy has no messages/sessions table');
    if (meta.schema_version === undefined) fail('the copy has no schema_version marker');
    if (!online) {
      const source = new DatabaseSync(srcDb, { readOnly: true });
      const expected = tableCounts(source);
      source.close();
      for (const table of COUNT_TABLES) {
        if (counts[table] !== expected[table]) fail(`row count mismatch for ${table}: source=${expected[table]} copy=${counts[table]}`);
      }
    }
    if (apply && configPath !== undefined) {
      const rewritten = rewriteOverlayStoreDir(configText, toDir);
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
      copyFileSync(configPath, `${configPath}.bak-relocate-${stamp}`);
      writeFileSync(configPath, rewritten.text, 'utf8');
      log(`config updated (storeDir ${rewritten.replaced ? 'replaced' : 'inserted'})`);
    }
    target.close();
    target = undefined;

    if (existsSync(dstDb)) rmSync(dstDb, { force: true });
    for (const sidecar of [`${dstDb}-wal`, `${dstDb}-shm`]) rmSync(sidecar, { force: true });
    renameSync(tmp, dstDb);
    log(`copied and verified: ${dstDb}`);
    if (meta.search_index_version !== undefined && String(meta.search_index_version) !== String(INDEX_VERSION)) {
      log(`note: copy has search_index_version=${meta.search_index_version}; the next start rebuilds once for ${INDEX_VERSION}`);
    }
    log('source database was left in place (rollback path)');
    return { ok: true, dryRun: false, from: fromDir, to: toDir, db: dstDb, sourceBytes: srcSize, counts, meta };
  } catch (error) {
    try { target?.close(); } catch { /* ignore */ }
    rmSync(tmp, { force: true });
    if (error instanceof RelocateError) throw error;
    fail(`verification failed on the copy: ${error?.message ?? error}`);
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url; }
  catch { return false; }
}

if (isMain()) {
  try {
    const options = parseRelocateArgs(process.argv.slice(2));
    if (options.help || !options.to) {
      process.stdout.write(
        'usage: node scripts/relocate-archive.mjs --from <dir> --to <dir> [--config <cordis.patch.yml>] [--apply] [--online] [--force]\n',
      );
      process.exit(options.help ? 0 : 2);
    }
    const result = await relocateArchive({ ...options, log: (line) => process.stdout.write(`  ${line}\n`) });
    if (result.dryRun) process.stdout.write('  dry run: validation passed, add --apply to copy\n');
    process.stdout.write('By DSH\n');
  } catch (error) {
    process.stderr.write(`relocate failed: ${error?.message ?? error}\n`);
    process.exit(1);
  }
}
