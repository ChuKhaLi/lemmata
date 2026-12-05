import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { isSourcePath } from '../init/files.js';
import { unlinkAll } from './link.js';

const execRaw = promisify(execFile);
const NUL = String.fromCharCode(0);
const BIG = 256 * 1024 * 1024;
const STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];

/** Env for every git call: the parent's, minus variables that would redirect git at the user's repo or index. */
function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of STRIP) delete env[k];
  return env;
}

function exec(args: string[], cwd: string): Promise<{ stdout: string }> {
  return execRaw('git', args, { cwd, env: gitEnv(), maxBuffer: BIG });
}

/** Resolve a user-supplied ref to a commit SHA; option-like refs are rejected by git. */
export async function resolveCommit(root: string, ref: string): Promise<string> {
  const { stdout } = await exec(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], root);
  return stdout.trim();
}

export type Worktree = { dir: string; cleanup(): Promise<void> };

const SIDE_DIR = '.lemmata-tmp';
const WT_PREFIX = 'lemmata-invert-';
const OWNER = 'owner';

/** The owner file's text: which run made the dir, for which repo. */
const ownerText = (root: string): string => JSON.stringify({ pid: process.pid, root: resolve(root) });
const sameRoot = (a: string, b: string): boolean =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

/** Every symlink or junction under `dir`, never following one. */
async function linksUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) out.push(p);
    else if (e.isDirectory()) out.push(...(await linksUnder(p)));
  }
  return out;
}

/**
 * Removes worktree dirs that an earlier run of this repo left behind when it was killed before its cleanup:
 * the owner file names `root` and a process that is gone. Junctions (linked node_modules) are unlinked
 * first, so the delete can never reach the main checkout's packages; then `git worktree prune`. Returns the
 * dirs removed. `base` defaults to where createWorktree puts worktrees of `root`.
 *
 * Only dirs this user made are touched: the base may be a shared temp dir, where another user could plant a
 * `lemmata-invert-*` dir (or swap its contents mid-delete). On POSIX the dir must be ours and private
 * (mkdtemp makes it 0700), so nobody else can write into it. A dir without a readable owner file is never
 * removed, whatever its age.
 */
export async function sweepStaleWorktrees(
  root: string,
  opts: { base?: string; side?: boolean; isAlive?: (pid: number) => boolean } = {},
): Promise<string[]> {
  const base = opts.base ?? worktreeBase(root);
  const side = opts.side ?? base !== tmpdir();
  const isAlive = opts.isAlive ?? pidAlive;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const swept: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(WT_PREFIX)) continue;
    const dir = join(base, e.name);
    const st = await lstat(dir).catch(() => null);
    if (st === null || !st.isDirectory()) continue;
    if (uid !== null && (st.uid !== uid || (st.mode & 0o077) !== 0)) continue; // not ours, or others can write into it
    let owner: { pid?: unknown; root?: unknown } | null;
    try {
      owner = JSON.parse(await readFile(join(dir, OWNER), 'utf8')) as { pid?: unknown; root?: unknown };
    } catch {
      continue;
    }
    if (owner === null || typeof owner.root !== 'string' || !sameRoot(owner.root, root)) continue;
    const pid = owner.pid;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && isAlive(pid)) continue;
    await unlinkAll(await linksUnder(dir));
    if ((await linksUnder(dir)).length > 0) continue; // a link would not go: never delete recursively through it
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    swept.push(dir);
  }
  if (swept.length > 0) await exec(['worktree', 'prune'], root);
  if (side) await rmdir(base).catch(() => undefined); // only when empty
  return swept;
}

/**
 * Where worktrees of `root` go: the temp dir when it is on the repo's volume, else a `.lemmata-tmp`
 * dir beside the repo. Builds such as Angular's on Windows break when the worktree and the linked
 * node_modules sit on different drives (they produce `C:\…\F:\…` paths). Never inside the repo, so
 * the repo's own globs and git status never see a worktree. On POSIX the root is always `/`, so the
 * temp dir is always kept.
 */
export function worktreeBase(root: string, tmp: string = tmpdir(), p: path.PlatformPath = path): string {
  const vol = (x: string): string => p.parse(p.resolve(x)).root.toLowerCase();
  if (vol(root) === vol(tmp)) return tmp;
  const parent = p.dirname(p.resolve(root));
  if (parent === p.resolve(root)) return tmp; // repo at a drive or share root: nowhere beside it
  return p.join(parent, SIDE_DIR);
}

/** Detached worktree of `ref` under a fresh dir on the repo's volume. Cleanup never uses `git worktree remove` (it follows junctions on Windows). */
export async function createWorktree(root: string, ref: string): Promise<Worktree> {
  const sha = await resolveCommit(root, ref);
  const parent = worktreeBase(root);
  const side = parent !== tmpdir();
  if (side) await mkdir(parent, { recursive: true });
  const base = await mkdtemp(join(parent, WT_PREFIX));
  // Lets a later run tell this worktree from a live one (see sweepStaleWorktrees).
  await writeFile(join(base, OWNER), ownerText(root));
  const dir = join(base, 'wt');
  const remove = async (): Promise<void> => {
    try {
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (side) await rmdir(parent).catch(() => undefined); // only when empty; another run may still use it
    } finally {
      await exec(['worktree', 'prune'], root);
    }
  };
  try {
    await exec(['worktree', 'add', '--detach', dir, sha], root);
  } catch (e) {
    await remove().catch(() => undefined);
    throw e;
  }
  let done = false;
  return {
    dir,
    async cleanup() {
      if (done) return;
      await remove();
      done = true;
    },
  };
}

const norm = (p: string): string => p.split(String.fromCharCode(92)).join('/');

/** Reverse-appliable diff of the source files a commit changed (tests, docs and excluded prefixes dropped). */
export async function sourceDiff(root: string, commit: string, opts: { exts: string[]; exclude: string[] }): Promise<string> {
  return (await sourceDiffWithPaths(root, commit, opts)).patch;
}

/** Like sourceDiff, plus the repo-relative paths the patch covers. */
export async function sourceDiffWithPaths(
  root: string,
  commit: string,
  opts: { exts: string[]; exclude: string[] },
): Promise<{ patch: string; paths: string[] }> {
  const sha = await resolveCommit(root, commit);
  const parent = await resolveCommit(root, `${sha}^`);
  const { stdout } = await exec(['diff', '--name-only', '-z', '--no-renames', parent, sha], root);
  const paths = stdout
    .split(NUL)
    .filter(Boolean)
    .map(norm)
    .filter((p) => isSourcePath(p, opts.exts))
    .filter((p) => !opts.exclude.some((x) => p === x.replace(/\/$/, '') || p.startsWith(x.endsWith('/') ? x : x + '/')));
  if (paths.length === 0) return { patch: '', paths };
  const diff = await exec(['--literal-pathspecs', 'diff', '--binary', '--no-renames', parent, sha, '--', ...paths], root);
  return { patch: diff.stdout, paths };
}

export function applyReverse(dir: string, patch: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return gitApply(dir, patch, ['-R', '--3way']);
}

/** Apply a seed patch forward (same mode as applyReverse, without -R). */
export function applyForward(dir: string, patch: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return gitApply(dir, patch, ['--3way']);
}

function gitApply(dir: string, patch: string, flags: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', ['apply', ...flags], { cwd: dir, env: gitEnv() });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: err.trim() || `git apply exited ${code}` }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(patch);
  });
}

export async function isCleanCheckout(root: string, paths: string[]): Promise<boolean> {
  const { stdout } = await exec(['--literal-pathspecs', 'status', '--porcelain', '--', ...paths], root);
  return stdout.trim() === '';
}

export async function commitSubject(root: string, sha: string): Promise<string> {
  const { stdout } = await exec(['log', '-1', '--format=%s', sha], root);
  return stdout.trim();
}

/** True when `root` is the top level of a git work tree (so repo-relative paths match cwd-relative ones). */
export async function isRepoTop(root: string): Promise<boolean> {
  try {
    const { stdout } = await exec(['rev-parse', '--is-inside-work-tree', '--show-prefix'], root);
    const [inside, prefix = ''] = stdout.split('\n');
    return inside === 'true' && prefix.trim() === '';
  } catch {
    return false;
  }
}

const CHUNK = 100;
const chunks = <T>(xs: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
};

/** Paths (files, or files under directory paths) that exist in `ref`'s tree, as seen from the repo `cwd`. */
export async function pathsAt(cwd: string, ref: string, paths: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const part of chunks(paths)) {
    const { stdout } = await exec(['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', ref, '--', ...part], cwd);
    for (const p of stdout.split(NUL).filter(Boolean)) found.add(norm(p));
  }
  return [...found].sort();
}

/** Copy the HEAD versions of `paths` into the worktree `wtDir` (run inside it; only paths present at `headSha`). Returns what was copied. */
export async function overlayFromCommit(wtDir: string, headSha: string, paths: string[]): Promise<string[]> {
  const present = await pathsAt(wtDir, headSha, paths);
  for (const part of chunks(present)) await exec(['--literal-pathspecs', 'checkout', headSha, '--', ...part], wtDir);
  return present;
}

/**
 * Delete the given repo-relative files from the worktree. A path that would resolve outside the worktree is skipped.
 * Plain file removal only (never recursive).
 */
export async function removeFiles(wtDir: string, paths: string[]): Promise<{ removed: string[]; skipped: string[] }> {
  const base = resolve(wtDir);
  const removed: string[] = [];
  const skipped: string[] = [];
  for (const p of paths) {
    const full = resolve(base, p);
    if (!full.startsWith(base + sep)) {
      skipped.push(p);
      continue;
    }
    await rm(full, { force: true });
    removed.push(p);
  }
  return { removed, skipped };
}
