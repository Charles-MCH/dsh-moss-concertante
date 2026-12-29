#!/usr/bin/env node
/**
 * Build the committed `main` tree and publish its runtime files as a local orphan
 * branch named `prebuilt`. The script never pushes and never touches the remote:
 * it only rebuilds the local branch, then prints the push command for a human.
 *
 * Usage: node scripts/release-prebuilt.mjs [--dry-run]
 *
 * Steps (each failure aborts, preserves the temp worktree, and exits non-zero):
 *   1. preflight      main branch, no tracked modifications, source commit, version
 *   2. build          npm run build in the main working tree
 *   3. worktree       temp dir + detached worktree at HEAD + orphan `prebuilt`
 *   4. populate       clear that worktree, copy only the runtime files plus
 *                     the docs/ and android/README.md the READMEs link to
 *   5. validate       required files + every package.json "files" entry
 *   6. commit         chore(prebuilt): <version> from <short sha> (root commit)
 *   7. cleanup        remove the temp worktree (verified under os.tmpdir()), prune
 *   8. print          commit, file count, dist size, push command
 *
 * Safety: removal targets are always validated to resolve under os.tmpdir();
 * `git clean -fdx`, `git reset --hard`, `git checkout` and force-push are never
 * used, and `.git` (the linked-worktree gitfile) is never deleted.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import os from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IS_WINDOWS = process.platform === 'win32';
const BRANCH = 'prebuilt';
const TMP_PREFIX = 'dsh-moss-prebuilt-';
const KNOWN_FLAGS = new Set(['--dry-run']);
const DRY_RUN = process.argv.includes('--dry-run');

/** Files copied verbatim from the (clean) main working tree when present. */
const SINGLE_FILES = [
  'cordis.patch.yml',
  'icon.svg',
  'package.json',
  'README.md',
  'README.en.md',
  'LICENSE',
  'CHANGELOG.md',
  'SECURITY.md',
];
/** Files that must exist in the published tree (validation fails without them). */
const REQUIRED_FILES = [
  'dist/index.js',
  'dist/client/index.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/zh.json',
  'locale/en.json',
  'docs/DETAIL.md',
];

class ReleaseError extends Error {}

/** State shared with the failure handler so a failed run can report what it kept. */
const state = { tmpRoot: null, worktreeDir: null };

function log(message = '') {
  console.log(message);
}

function fail(message) {
  throw new ReleaseError(message);
}

/** Run git with captured output; abort on a non-zero exit unless allowFailure. */
function git(args, { cwd = repoRoot, allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true });
  if (result.error) fail(`could not run git ${args.join(' ')}: ${result.error.message}`);
  if (!allowFailure && result.status !== 0) {
    const detail = String(result.stderr ?? '').trim();
    fail(`git ${args.join(' ')} failed (exit ${result.status})${detail ? `\n${detail}` : ''}`);
  }
  return result;
}

function gitText(args, options) {
  return String(git(args, options).stdout ?? '').trim();
}

function hasRef(ref, cwd = repoRoot) {
  return git(['show-ref', '--verify', '--quiet', ref], { cwd, allowFailure: true }).status === 0;
}

/** Normalise a path for safety checks (case-insensitive handles Windows paths). */
function normForCompare(value) {
  const resolved = resolve(value);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

/** True when child resolves strictly inside parent (never equal to it). */
function isWithin(parent, child) {
  const rel = relative(normForCompare(parent), normForCompare(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertInsideTmp(target, label) {
  if (!isWithin(os.tmpdir(), target)) {
    fail(`refusing to touch ${label} outside the OS temp directory: ${resolve(target)}`);
  }
}

/** Recursively list files under dir (POSIX-style relative paths), skipping `.git`. */
function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = join(dir, entry.name);
    const stat = entry.isSymbolicLink() ? lstatSync(full) : statSync(full);
    if (stat.isDirectory()) walkFiles(full, base, out);
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let index = -1;
  do {
    value /= 1024;
    index += 1;
  } while (value >= 1024 && index < units.length - 1);
  return `${value.toFixed(2)} ${units[index]}`;
}

function globToRegExp(pattern) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}

function readManifest(file) {
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function listLocaleJson() {
  const localeDir = join(repoRoot, 'locale');
  if (!existsSync(localeDir)) return [];
  return readdirSync(localeDir)
    .filter((name) => name.endsWith('.json'))
    .filter((name) => {
      try {
        return statSync(join(localeDir, name)).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

// ---------------------------------------------------------------------------
// Step 1: preflight
// ---------------------------------------------------------------------------

function preflight() {
  log('== 1/8 preflight ==');
  const branch = gitText(['branch', '--show-current']);
  if (branch !== 'main') {
    fail(`must run from branch "main"; current branch is ${branch ? `"${branch}"` : 'detached HEAD'}`);
  }
  const status = gitText(['status', '--porcelain', '--untracked-files=no']);
  if (status.length > 0) {
    fail(`tracked working-tree changes are present; commit or stash them first:\n${status}`);
  }
  const sourceCommit = gitText(['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40,64}$/.test(sourceCommit)) fail(`unexpected source commit id: ${sourceCommit}`);
  const sourceShort = gitText(['rev-parse', '--short', 'HEAD']);
  let manifest;
  try {
    manifest = readManifest(join(repoRoot, 'package.json'));
  } catch (error) {
    fail(`cannot read package.json: ${error.message}`);
  }
  const version = manifest?.version;
  if (typeof version !== 'string' || version.length === 0) fail('package.json has no version');

  const info = {
    sourceCommit,
    sourceShort,
    version,
    localPrebuilt: hasRef(`refs/heads/${BRANCH}`),
    remotePrebuilt: hasRef(`refs/remotes/origin/${BRANCH}`),
  };
  log('  branch: main (OK)');
  log('  tracked changes: none (OK)');
  log(`  source commit: ${sourceCommit} (${sourceShort})`);
  log(`  version: ${version}`);
  log(`  local branch ${BRANCH}: ${info.localPrebuilt ? 'exists (will be replaced)' : 'absent (will be created)'}`);
  log(`  remote-tracking origin/${BRANCH}: ${info.remotePrebuilt ? 'exists' : 'absent'}`);
  return info;
}

// ---------------------------------------------------------------------------
// Step 2: build
// ---------------------------------------------------------------------------

function runBuild() {
  log('== 2/8 build ==');
  // On Windows, .cmd shims (npm.cmd) need cmd.exe; spawning them directly is refused.
  // A single command string with shell:true keeps Node from warning about unescaped
  // args (DEP0190), since `run build` is a fixed literal here.
  const result = IS_WINDOWS
    ? spawnSync('npm.cmd run build', { cwd: repoRoot, stdio: 'inherit', shell: true, windowsHide: true })
    : spawnSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit', windowsHide: true });
  if (result.error) fail(`could not run npm run build: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`npm run build failed (exit ${result.status ?? `signal ${result.signal}`})`);
  }
  log('  build finished');
}

// ---------------------------------------------------------------------------
// Step 3: temporary worktree + orphan branch
// ---------------------------------------------------------------------------

function prepareWorktree(info) {
  log('== 3/8 temporary worktree and orphan branch ==');
  const tmpRoot = mkdtempSync(join(os.tmpdir(), TMP_PREFIX));
  state.tmpRoot = tmpRoot;
  const worktreeDir = join(tmpRoot, 'worktree');
  state.worktreeDir = worktreeDir;
  assertInsideTmp(worktreeDir, 'temporary worktree');
  log(`  temp dir: ${tmpRoot}`);

  // Detached worktree in a throwaway directory; the main working tree stays untouched.
  git(['worktree', 'add', '--detach', worktreeDir, info.sourceCommit]);

  const current = gitText(['branch', '--show-current'], { cwd: worktreeDir });
  if (current === BRANCH) {
    fail(`refusing to delete branch "${BRANCH}" while it is checked out in the temp worktree`);
  }

  // Idempotency: an existing local `prebuilt` branch is deleted here (local only),
  // then recreated as a fresh orphan. Remotes are never touched.
  if (hasRef(`refs/heads/${BRANCH}`, worktreeDir)) {
    git(['branch', '-D', BRANCH], { cwd: worktreeDir });
    log(`  deleted existing local branch ${BRANCH} (remote untouched)`);
  }
  git(['switch', '--orphan', BRANCH], { cwd: worktreeDir });
  log(`  worktree at ${info.sourceShort} now on orphan branch ${BRANCH}`);
  return worktreeDir;
}

// ---------------------------------------------------------------------------
// Step 4: clear the temp worktree and copy runtime files
// ---------------------------------------------------------------------------

/** Clear the index (when non-empty) and delete every entry except `.git`. */
function clearWorktree(worktreeDir) {
  assertInsideTmp(worktreeDir, 'temporary worktree');
  const indexEntries = String(git(['ls-files', '-z'], { cwd: worktreeDir }).stdout ?? '');
  if (indexEntries.length > 0) {
    // `git switch --orphan` usually empties the index already; only run the
    // pathspec command when there is something to remove (it errors on empty).
    git(['rm', '-rf', '--cached', '.'], { cwd: worktreeDir });
  } else {
    log('  index is already empty after creating the orphan branch');
  }
  if (gitText(['ls-files'], { cwd: worktreeDir }).length > 0) {
    fail('internal error: temp worktree index is not empty after clearing it');
  }
  for (const entry of readdirSync(worktreeDir, { withFileTypes: true })) {
    // In a linked worktree `.git` is a gitfile pointing at the main repo's
    // metadata; deleting it would corrupt worktree bookkeeping.
    if (entry.name === '.git') continue;
    const full = join(worktreeDir, entry.name);
    assertInsideTmp(full, 'temp worktree entry');
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) unlinkSync(full);
    else rmSync(full, { recursive: true, force: true });
  }
  const leftovers = readdirSync(worktreeDir).filter((name) => name !== '.git');
  if (leftovers.length > 0) fail(`temp worktree still has entries: ${leftovers.join(', ')}`);
}

/** Copy one runtime entry from the main working tree if it exists. */
function copyIfExists(worktreeDir, relPath) {
  const source = join(repoRoot, relPath);
  if (!existsSync(source)) {
    log(`  skip (missing): ${relPath}`);
    return false;
  }
  const target = join(worktreeDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true, force: true });
  log(`  copied: ${relPath}`);
  return true;
}

function populateWorktree(worktreeDir) {
  log('== 4/8 populate runtime files ==');
  clearWorktree(worktreeDir);
  copyIfExists(worktreeDir, 'dist');
  for (const relPath of SINGLE_FILES) copyIfExists(worktreeDir, relPath);
  for (const name of listLocaleJson()) copyIfExists(worktreeDir, `locale/${name}`);
  // The READMEs link to docs/* and android/README.md; ship them so those links
  // resolve on the prebuilt branch too. An install still takes only the
  // package.json "files" entries.
  copyIfExists(worktreeDir, 'docs');
  copyIfExists(worktreeDir, 'android/README.md');
  // Verify the copy did not create anything outside the validated worktree.
  assertInsideTmp(worktreeDir, 'temporary worktree');
}

// ---------------------------------------------------------------------------
// Step 5: validation
// ---------------------------------------------------------------------------

function validate(worktreeDir) {
  log('== 5/8 validate ==');
  const problems = [];
  for (const relPath of REQUIRED_FILES) {
    const full = join(worktreeDir, relPath);
    if (!existsSync(full) || !statSync(full).isFile()) problems.push(`missing required file: ${relPath}`);
  }
  let manifest = null;
  try {
    manifest = readManifest(join(worktreeDir, 'package.json'));
  } catch (error) {
    problems.push(`package.json is not valid JSON: ${error.message}`);
  }
  if (manifest && (!Array.isArray(manifest.files) || manifest.files.length === 0)) {
    problems.push('package.json has no non-empty "files" array');
  }
  const files = walkFiles(worktreeDir);
  if (Array.isArray(manifest?.files)) {
    for (const entry of manifest.files) {
      if (typeof entry !== 'string' || entry.length === 0) {
        problems.push(`invalid package.json "files" entry: ${JSON.stringify(entry)}`);
        continue;
      }
      const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '');
      if (/[*?]/.test(normalized)) {
        const matcher = globToRegExp(normalized);
        if (!files.some((file) => matcher.test(file))) {
          problems.push(`package.json "files" entry matched nothing: ${entry}`);
        }
      } else if (!existsSync(join(worktreeDir, normalized))) {
        problems.push(`package.json "files" entry is missing: ${entry}`);
      }
    }
  }
  if (problems.length > 0) fail(`validation failed:\n  - ${problems.join('\n  - ')}`);

  let distFiles = 0;
  let distBytes = 0;
  for (const file of files) {
    if (!file.startsWith('dist/')) continue;
    distFiles += 1;
    distBytes += statSync(join(worktreeDir, file)).size;
  }
  const stats = { files: files.length, distFiles, distBytes };
  log(`  required files present; package.json "files" entries all present`);
  log(`  files: ${stats.files}; dist: ${stats.distFiles} files, ${stats.distBytes} bytes (${formatBytes(stats.distBytes)})`);
  return { files, stats };
}

// ---------------------------------------------------------------------------
// Step 6: commit
// ---------------------------------------------------------------------------

function commitPrebuilt(worktreeDir, info, stats) {
  log('== 6/8 commit ==');
  git(['add', '-A'], { cwd: worktreeDir });
  const subject = `chore(prebuilt): ${info.version} from ${info.sourceShort}`;
  const body = `Generated by scripts/release-prebuilt.mjs from main ${info.sourceCommit}. Do not edit by hand.`;
  git(['commit', '-m', subject, '-m', body], { cwd: worktreeDir });
  const full = gitText(['rev-parse', 'HEAD'], { cwd: worktreeDir });
  const short = gitText(['rev-parse', '--short', 'HEAD'], { cwd: worktreeDir });
  const parents = gitText(['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: worktreeDir }).split(/\s+/).slice(1);
  if (parents.length !== 0) fail(`internal error: ${BRANCH} commit has parent(s): ${parents.join(', ')}`);
  log(`  commit: ${short} (${full}), orphan root commit`);
  log(`  subject: ${subject}`);
  return { full, short, files: stats.files, distFiles: stats.distFiles, distBytes: stats.distBytes };
}

// ---------------------------------------------------------------------------
// Step 7: cleanup
// ---------------------------------------------------------------------------

function cleanupWorktree() {
  log('== 7/8 clean up temp worktree ==');
  const worktreeDir = state.worktreeDir;
  const tmpRoot = state.tmpRoot;
  assertInsideTmp(worktreeDir, 'temporary worktree');
  assertInsideTmp(tmpRoot, 'temporary directory');
  git(['worktree', 'remove', '--force', worktreeDir]);
  git(['worktree', 'prune']);
  if (existsSync(worktreeDir)) fail(`temp worktree was not removed: ${worktreeDir}`);
  if (existsSync(tmpRoot)) {
    assertInsideTmp(tmpRoot, 'temporary directory');
    const leftovers = readdirSync(tmpRoot);
    if (leftovers.length === 0) rmdirSync(tmpRoot);
    else log(`  note: keeping ${tmpRoot} because it is not empty: ${leftovers.join(', ')}`);
  }
  state.worktreeDir = null;
  state.tmpRoot = null;
  log('  removed temp worktree and pruned worktree metadata');
}

// ---------------------------------------------------------------------------
// Step 8: result
// ---------------------------------------------------------------------------

function printResult(info, result) {
  log('== 8/8 result ==');
  const full = gitText(['rev-parse', `refs/heads/${BRANCH}`]);
  const short = gitText(['rev-parse', '--short', `refs/heads/${BRANCH}`]);
  if (full !== result.full) fail(`branch ${BRANCH} points to unexpected commit ${full}`);
  const remoteExists = hasRef(`refs/remotes/origin/${BRANCH}`);
  log(`  branch:  ${BRANCH} (orphan, root commit)`);
  log(`  commit:  ${short} (${full})`);
  log(`  source:  main ${info.sourceShort} (${info.sourceCommit}), version ${info.version}`);
  log(`  files:   ${result.files}`);
  log(`  dist:    ${result.distFiles} files, ${result.distBytes} bytes (${formatBytes(result.distBytes)})`);
  log('');
  log('Push manually when ready (this script never pushes):');
  log(`  git push origin ${BRANCH}`);
  if (remoteExists) {
    log(`Note: remote-tracking origin/${BRANCH} already exists locally. If the remote branch was updated since, use:`);
    log(`  git push --force-with-lease origin ${BRANCH}`);
  }
}

// ---------------------------------------------------------------------------
// Dry run (read-only)
// ---------------------------------------------------------------------------

function printDryRun(info) {
  log('');
  log('== dry run: no changes will be made ==');
  log('Planned steps:');
  log('  1. preflight (done above)');
  log('  2. npm run build in the main working tree');
  log(
    `  3. create a unique temp dir under ${resolve(os.tmpdir())}, add a detached worktree at ${info.sourceCommit}, then switch it to an orphan "${BRANCH}" branch` +
      (info.localPrebuilt ? ` (deleting the existing local "${BRANCH}" branch in that worktree first)` : ''),
  );
  log(`  4. clear that temp worktree's index and files (never its .git), then copy runtime files plus docs/ and android/README.md from the main working tree`);
  log('  5. validate required files and every package.json "files" entry');
  log(`  6. git add -A && git commit -m "chore(prebuilt): ${info.version} from ${info.sourceShort}"`);
  log('  7. remove the temp worktree (verified under os.tmpdir()) and run git worktree prune');
  log('  8. print the result and the manual push command (never pushes)');
  log('');
  log('Runtime files that would be included (when present after the build):');

  const distDir = join(repoRoot, 'dist');
  if (existsSync(distDir)) {
    const current = walkFiles(distDir, distDir);
    let bytes = 0;
    for (const file of current) bytes += statSync(join(distDir, file)).size;
    log(`  - dist/  (current build output: ${current.length} files, ${formatBytes(bytes)}; will be rebuilt by npm run build)`);
  } else {
    log('  - dist/  (not present now; will be produced by npm run build)');
  }
  for (const relPath of SINGLE_FILES) {
    log(`  - ${relPath}${existsSync(join(repoRoot, relPath)) ? '' : '  [missing: validation will fail unless produced]'}`);
  }
  const locales = listLocaleJson();
  if (locales.length === 0) log('  - locale/*.json  [none found]');
  else for (const name of locales) log(`  - locale/${name}`);
  log(`  - docs/  (all files; docs/DETAIL.md is required${existsSync(join(repoRoot, 'docs/DETAIL.md')) ? '' : ' and currently missing: validation will fail'})`);
  log(`  - android/README.md${existsSync(join(repoRoot, 'android/README.md')) ? '' : '  [missing: skipped]'}`);
  log('');
  log(`After a real run, push with (not executed here): git push origin ${BRANCH}`);
  log('Dry run complete; nothing was changed.');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const unknown = process.argv.slice(2).filter((arg) => !KNOWN_FLAGS.has(arg));
  if (unknown.length > 0) {
    fail(`unknown argument(s): ${unknown.join(' ')}\nusage: node scripts/release-prebuilt.mjs [--dry-run]`);
  }

  const info = preflight();
  if (DRY_RUN) {
    printDryRun(info);
    return;
  }

  runBuild();
  const worktreeDir = prepareWorktree(info);
  populateWorktree(worktreeDir);
  const { stats } = validate(worktreeDir);
  const result = commitPrebuilt(worktreeDir, info, stats);
  cleanupWorktree();
  printResult(info, result);
}

try {
  main();
} catch (error) {
  const message = error instanceof ReleaseError ? error.message : (error?.stack ?? String(error));
  console.error(`\n[release-prebuilt] FAILED: ${message}`);
  if (state.worktreeDir) {
    console.error(`[release-prebuilt] temp worktree preserved for inspection: ${state.worktreeDir}`);
    console.error(
      `[release-prebuilt] clean up manually with: git -C "${repoRoot}" worktree remove --force "${state.worktreeDir}" && git -C "${repoRoot}" worktree prune`,
    );
    if (state.tmpRoot) console.error(`[release-prebuilt] then delete: ${state.tmpRoot}`);
  } else if (state.tmpRoot) {
    console.error(`[release-prebuilt] temp dir preserved for inspection: ${state.tmpRoot}`);
  }
  console.error('[release-prebuilt] the main branch was not modified by this script.');
  process.exitCode = 1;
}
