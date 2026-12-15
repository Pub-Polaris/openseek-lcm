/**
 * Which checkout the plugin is running from, and how to move it.
 *
 * The desktop profile links this repository, so the branch in the working tree
 * *is* the installed code: switching is a git operation, not a reinstall, and it
 * needs no pnpm run. It only takes effect after a restart, because the Cordis
 * loader keeps the module generation it first imported -- so every successful
 * switch reports `restartRequired` rather than claiming the change is live.
 *
 * The git calls are deliberately narrow. A dirty tree is refused instead of
 * stashed: the working tree here is the developer's own, and a silent stash is
 * the kind of help that costs someone an afternoon. Only the three release
 * branches are offered, because a name outside them is not a path anyone should
 * reach by clicking.
 *
 * @module openseek-lcm/source
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * Every git call gets a deadline. `fetch` on a slow or dead remote used to hold
 * the HTTP request open indefinitely -- the settings page had no answer and the
 * host had a pending request; a timeout turns both into one clear refusal.
 */
const GIT_TIMEOUT_MS = 20_000;
const execFileAsync = promisify(execFile);
const run = (command, args, options = {}) =>
  execFileAsync(command, args, { timeout: GIT_TIMEOUT_MS, windowsHide: true, ...options });

/** The repository root, derived from this module's own location. */
export const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The branches the control offers, in the order it shows them.
 *
 * `summary` is the one line the UI puts under each choice: what kind of code it
 * is, in the words a user needs to pick, not a description of the branch model.
 */
export const SOURCE_BRANCHES = Object.freeze([
  Object.freeze({
    name: 'main',
    summary: '主分支。适合追求近乎稳定的用户，此分支改动相对谨慎。',
  }),
  Object.freeze({
    name: 'dev',
    summary:
      '开发分支。适合想尝鲜新功能、或与 opencode-lcm 上游相关更新后需要做代码修订的用户级测试。可能有破坏性更新。',
  }),
  Object.freeze({
    name: 'polaris',
    summary:
      '北极星分支。必然对当前缓存产生重大影响与改动（会导致缓存失效），适合非正式开发环境测试与尝鲜；此处为实验性代码，随时会被移除。',
  }),
]);

/**
 * Where the running copy can come from.
 *
 * `local` switches this checkout -- seconds, works offline, and the code stays
 * editable. `github` has the profile install that branch with pnpm: the only way
 * to run without a local clone, at the cost of a network install and a lockfile
 * change on every switch.
 */
export const SOURCE_MODES = Object.freeze([
  Object.freeze({ id: 'local', summary: '本地仓库。秒级切换，可离线，能直接改代码。' }),
  Object.freeze({ id: 'github', summary: 'GitHub 分支。不依赖本地克隆，每次切换要联网重装。' }),
]);

/** The package spec that installs one branch straight from GitHub. */
export function gitHubSpec(branch) {
  return `github:Pub-Polaris/openseek-lcm#${branch}`;
}

/**
 * The package spec that pins one commit.
 *
 * Installing by branch name is what broke branch switching: pnpm resolves a branch
 * to a commit once and freezes it in `pnpm-lock.yaml`, so handing it the same branch
 * again changes nothing -- it sees the spec it already recorded. A commit makes the
 * spec itself move when the branch moves, which is the only thing that forces a
 * re-resolve.
 *
 * It also makes "the commit that was vetted is the commit that runs" true in the
 * install, not just in the check.
 */
export function gitHubSpecAt(sha) {
  return `github:Pub-Polaris/openseek-lcm#${String(sha).trim()}`;
}

/** The package spec that installs this checkout as a link. */
export function linkSpec(repoDir = REPO_DIR) {
  return `link:${String(repoDir).replace(/\\/g, '/')}`;
}

/**
 * A spec that is safe to hand to a browser.
 *
 * `link:` carries an absolute path, which names the account and the checkout
 * layout. The page only needs to know *that* the install is a link, not where the
 * user keeps their files. Git specs name a public repository and hold no secret,
 * so they pass through unchanged.
 */
export function redactSpec(spec) {
  const text = String(spec ?? '');
  return /^link:/i.test(text) ? 'link:<local checkout>' : text;
}

/** Remembered branch heads, one JSON object, kept beside the archive. */
export function readSeenHeads(seenFile) {
  try {
    const parsed = JSON.parse(readFileSync(seenFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Record the head a branch resolved to, so a later rewrite is detectable. */
export function recordBranchHead(branch, sha, seenFile) {
  if (typeof seenFile !== 'string' || seenFile.length === 0) return;
  const seen = readSeenHeads(seenFile);
  seen[branch] = sha;
  try {
    writeFileSync(seenFile, `${JSON.stringify(seen, null, 2)}\n`, 'utf8');
  } catch {
    // Losing the record only weakens rewrite detection; it must not fail the install.
  }
}

/**
 * Whether a branch head may be installed.
 *
 * The plugin runs with the user's own privileges, so "install whatever that branch
 * points at" is a supply-chain hole: one force-push or one stolen token is
 * arbitrary code execution in the Host. The rule is that only a commit already
 * merged into `main` may be installed, because `main` is the branch a human
 * reviews; `allowUnmerged` is the explicit escape hatch for trying a branch first.
 *
 * Rewritten history is refused separately: when a branch head stops being a
 * descendant of the head last recorded, the branch was force-pushed or the remote
 * is not the one that produced the earlier head.
 *
 * @param {string} branch
 * @param {{allowUnmerged?: boolean, seen?: Record<string, string>, repoDir?: string}} [options]
 * @returns {Promise<{ok: true, sha: string}
 *   | {ok: false, reason: string, sha?: string, seen?: string}>}
 */
export async function checkInstallable(branch, { allowUnmerged = false, seen = {}, repoDir = REPO_DIR } = {}) {
  if (!SOURCE_BRANCHES.some((entry) => entry.name === branch)) {
    return { ok: false, reason: `unknown-branch: ${branch}` };
  }

  // The directory used to be inferred from where the plugin is installed, which
  // stops being a checkout the moment the profile installs it from npm. Every git
  // command then failed with `not a git repository` and the page showed that as if
  // it were a fact about the branch. Say what is actually missing instead.
  if (!looksLikeRepo(repoDir)) {
    return {
      ok: false,
      reason: `no-checkout: ${repoDir} is not a git repository — set source.repoDir to a clone of Pub-Polaris/openseek-lcm`,
    };
  }

  let sha;
  try {
    await run('git', ['-C', repoDir, 'fetch', '--quiet', 'origin', branch, 'main']);
    const resolved = await run('git', ['-C', repoDir, 'rev-parse', `origin/${branch}`]);
    sha = resolved.stdout.trim();
  } catch (error) {
    return { ok: false, reason: `cannot resolve origin/${branch}: ${error?.message ?? error}` };
  }

  const previous = typeof seen[branch] === 'string' ? seen[branch] : undefined;
  if (previous !== undefined && previous !== sha) {
    const descended = await run('git', ['-C', repoDir, 'merge-base', '--is-ancestor', previous, sha])
      .then(() => true)
      .catch(() => false);
    if (!descended) {
      return { ok: false, reason: `origin/${branch} was rewritten (${previous.slice(0, 7)} is not an ancestor of ${sha.slice(0, 7)})`, sha, seen: previous };
    }
  }

  if (!allowUnmerged) {
    const merged = await run('git', ['-C', repoDir, 'merge-base', '--is-ancestor', sha, 'origin/main'])
      .then(() => true)
      .catch(() => false);
    if (!merged) {
      return { ok: false, reason: `origin/${branch} is not merged into origin/main (${sha.slice(0, 7)})`, sha };
    }
  }

  return { ok: true, sha };
}

/**
 * Whether a directory is a git checkout.
 *
 * Cheap on purpose: it is a precondition check, not a repository probe. A worktree
 * keeps `.git` as a file rather than a directory, so existence is the whole test.
 */
export function looksLikeRepo(repoDir) {
  if (typeof repoDir !== 'string' || repoDir.length === 0) return false;
  return existsSync(join(repoDir, '.git'));
}

/**
 * Branch heads with the version each one carries.
 *
 * The list used to be static, so the page named three branches and told you
 * nothing about what was on them. Each row now carries the version that branch's
 * `package.json` declares and the commit it points at, which is what lets someone
 * pick a branch knowing what they are picking.
 *
 * @param {string} [repoDir]
 * @param {Array<{name: string, summary: string}>} [branches]
 * @returns {Promise<Array<{name: string, summary: string, version: string, sha: string}>>}
 */
export async function readBranchHeads(repoDir = REPO_DIR, branches = SOURCE_BRANCHES) {
  // Without a checkout there is nothing to read: skip the six git calls rather than
  // let each one fail and report the failure as if the branches had no head.
  const usable = looksLikeRepo(repoDir);
  const out = [];
  for (const entry of branches) {
    let sha = '';
    let version = '';
    if (!usable) {
      out.push({ ...entry, version, sha });
      continue;
    }
    try {
      sha = (await run('git', ['-C', repoDir, 'rev-parse', '--short', `origin/${entry.name}`])).stdout.trim();
    } catch {
      // A branch nobody has pushed yet simply has no head to show.
    }
    if (sha.length > 0) {
      try {
        const manifest = await run('git', ['-C', repoDir, 'show', `origin/${entry.name}:package.json`]);
        version = String(JSON.parse(manifest.stdout)?.version ?? '');
      } catch {
        // A branch without a readable manifest keeps an empty version.
      }
    }
    out.push({ ...entry, version, sha });
  }
  return out;
}

/**
 * Whether a request may drive the source route.
 *
 * That route changes state, and the HTTP carrier hands a plain handler neither a
 * Peer nor anything it can verify -- only `resource` routes receive a Peer, and
 * those accept GET/HEAD alone, so the RPC gateway's owner check is unavailable
 * here. What is checkable is who the request believes it is talking to:
 *
 * - a loopback Host, which keeps the route local even if the bind address widens
 *   later, and
 * - a same-origin Origin / `Sec-Fetch-Site`, so a page on another site cannot
 *   drive it through the user's own browser.
 *
 * This cannot tell two local processes apart: anything running as the same user
 * can send these headers too. It is a boundary, not an identity check.
 *
 * @param {{headers: Record<string, string | string[] | undefined>}} request
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function sourceRequestGuard(request) {
  const raw = request?.headers?.host;
  const host = String(Array.isArray(raw) ? raw[0] ?? '' : raw ?? '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) {
    return { ok: false, reason: `not loopback (${host || 'no host header'})` };
  }

  const site = request.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
    return { ok: false, reason: `cross-site request (${site})` };
  }

  const origin = request.headers.origin;
  if (typeof origin === 'string') {
    let originHost;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return { ok: false, reason: `unparsable origin (${origin})` };
    }
    if (originHost !== host) return { ok: false, reason: `origin ${originHost} does not match host ${host}` };
  }

  return { ok: true };
}

const normalizePath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Whether an installed spec already links this checkout. */
export function sameLinkSpec(spec, repoDir = REPO_DIR) {
  const text = String(spec ?? '');
  if (!/^link:/i.test(text)) return false;
  return normalizePath(text.slice(5)) === normalizePath(repoDir);
}

/**
 * Whether an installed spec already names this GitHub branch.
 *
 * pnpm rewrites `github:owner/repo#branch` into `git+https://…#branch`, so the
 * comparison looks at owner/repo and the ref, not at the string the caller sent.
 */
export function sameGitHubSpec(spec, branch) {
  const text = String(spec ?? '');
  if (!/openseek-lcm/i.test(text) || !/github/i.test(text)) return false;
  const ref = text.split('#')[1];
  return typeof ref === 'string' && ref.trim() === branch;
}

/**
 * Read the checkout behind the running plugin.
 *
 * Fails soft: an npm-installed copy has no `.git` above it, and reporting that as
 * a plain "not a checkout" is better than throwing into a command handler.
 *
 * @param {string} [repoDir]
 * @returns {Promise<{ok: true, branch: string, sha: string, dirty: string[],
 *   branches: Array<{name: string, summary: string}>}
 *   | {ok: false, reason: string}>}
 */
export async function readSource(repoDir = REPO_DIR) {
  if (!looksLikeRepo(repoDir)) {
    return {
      ok: false,
      reason: `${repoDir} is not a git repository — set source.repoDir to a clone of Pub-Polaris/openseek-lcm`,
    };
  }
  try {
    const [branch, sha, status] = await Promise.all([
      run('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']),
      run('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD']),
      run('git', ['-C', repoDir, 'status', '--porcelain']),
    ]);
    return {
      ok: true,
      branch: branch.stdout.trim(),
      sha: sha.stdout.trim(),
      dirty: status.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
      branches: SOURCE_BRANCHES.map((entry) => ({ ...entry })),
    };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

/**
 * Move the checkout to one of `SOURCE_BRANCHES`.
 *
 * @param {string} branch
 * @param {string} [repoDir]
 * @returns {Promise<{ok: true, changed: boolean, branch: string, sha: string,
 *   restartRequired: boolean}
 *   | {ok: false, reason: string, dirty?: string[]}>}
 */
export async function switchSource(branch, repoDir = REPO_DIR) {
  if (!SOURCE_BRANCHES.some((entry) => entry.name === branch)) {
    return { ok: false, reason: `unknown-branch: ${branch}` };
  }

  const current = await readSource(repoDir);
  if (!current.ok) return current;
  if (current.dirty.length > 0) {
    return { ok: false, reason: 'working tree has uncommitted changes', dirty: current.dirty };
  }

  // Always fetch first: "switch to dev" has to mean "run dev as it is now", not
  // "run whatever dev was when this clone last fetched". A failed fetch (offline,
  // or a clone with no remote) is not fatal -- it degrades to the branch as it
  // already stands, and the result says so.
  const fetched = await run('git', ['-C', repoDir, 'fetch', '--quiet', 'origin', branch])
    .then(() => true)
    .catch(() => false);

  if (current.branch === branch) {
    // Already on it: the useful action is advancing, not switching.
    if (!fetched) {
      return { ok: true, changed: false, branch, sha: current.sha, fresh: false, restartRequired: false };
    }
    try {
      await run('git', ['-C', repoDir, 'merge', '--ff-only', `origin/${branch}`]);
    } catch (error) {
      return { ok: false, reason: `cannot fast-forward ${branch}: ${error?.message ?? error}` };
    }
    const advanced = await readSource(repoDir);
    const sha = advanced.ok ? advanced.sha : current.sha;
    const changed = sha !== current.sha;
    return { ok: true, changed, branch, sha, fresh: true, restartRequired: changed };
  }

  // Never `git switch -C <branch> origin/<branch>`: that resets the local branch
  // to the remote tip, and any commit that was never pushed is gone. A switch may
  // only fast-forward. When the local branch has moved on, refuse and say why.
  if (fetched) {
    const localExists = await run('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
      .then(() => true)
      .catch(() => false);
    if (localExists) {
      const canFastForward = await run('git', ['-C', repoDir, 'merge-base', '--is-ancestor', `refs/heads/${branch}`, `origin/${branch}`])
        .then(() => true)
        .catch(() => false);
      if (!canFastForward) {
        return {
          ok: false,
          reason: `local ${branch} has commits that are not on origin/${branch}; refusing to discard them`,
        };
      }
    }
  }
  try {
    await run('git', ['-C', repoDir, 'switch', branch]);
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
  if (fetched) {
    try {
      await run('git', ['-C', repoDir, 'merge', '--ff-only', `origin/${branch}`]);
    } catch (error) {
      return { ok: false, reason: `cannot fast-forward ${branch} to origin/${branch}: ${error?.message ?? error}` };
    }
  }

  const after = await readSource(repoDir);
  return {
    ok: true,
    changed: true,
    branch,
    sha: after.ok ? after.sha : '?',
    fresh: fetched,
    restartRequired: true,
  };
}

/** One human-readable block for the `/lcm source` command. */
export function renderSource(source) {
  if (!source.ok) return `Source: not a git checkout (${source.reason})`;
  const dirty = source.dirty.length > 0 ? `, ${source.dirty.length} uncommitted` : '';
  const lines = [
    `Source: ${source.branch} @ ${source.sha}${dirty}`,
    ...source.branches.map((entry) => `  ${entry.name === source.branch ? '*' : ' '} ${entry.name.padEnd(8)} ${entry.summary}`),
  ];
  if (source.dirty.length > 0) {
    lines.push('', 'Uncommitted:', ...source.dirty.map((line) => `  ${line}`));
  }
  return lines.join('\n');
}

/** One human-readable line for a switch attempt. */
export function renderSwitch(result) {
  if (!result.ok) {
    const dirty = Array.isArray(result.dirty) && result.dirty.length > 0 ? `\nUncommitted:\n${result.dirty.map((line) => `  ${line}`).join('\n')}` : '';
    return `Switch refused: ${result.reason}${dirty}`;
  }
  const stale = result.fresh === false ? ' (origin unreachable, so this is the local branch)' : '';
  if (!result.changed) return `Already on ${result.branch} @ ${result.sha}${stale}.`;
  return `Switched to ${result.branch} @ ${result.sha}${stale}. Restart DSH for it to take effect.`;
}
