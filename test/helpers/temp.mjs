/**
 * One place that decides where the tests write.
 *
 * The suites used `os.tmpdir()`, which is the system drive. A full run creates
 * dozens of databases, and 773 of them (50 MB) had accumulated in
 * `C:\Users\<user>\AppData\Local\Temp` before this existed. The archive was moved
 * off that drive deliberately -- its health is the scarce resource -- so tests must
 * not put their scratch data back on it.
 *
 * Resolution order:
 *   1. `DSH_LCM_TEST_TMP` -- an explicit root, for a CI runner with its own scratch disk
 *   2. `<repo>/.tmp`      -- same drive as the checkout, gitignored, cleaned by `makeTempDir`'s caller
 *
 * @module test/helpers/temp
 */

import { mkdirSync, mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

/** Where test scratch data lives. Exported so a suite can report it. */
export const TEST_TMP_ROOT = process.env.DSH_LCM_TEST_TMP || join(REPO_ROOT, '.tmp');

/**
 * Create one scratch directory under {@link TEST_TMP_ROOT}.
 *
 * @param {string} prefix directory name prefix
 * @returns {string} the created path
 */
export function makeTempDir(prefix) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TEST_TMP_ROOT, prefix));
}
