import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export type FileChange = { path: string; before: string | null; after: string | null };

/** A hooks dir that never exists, so no repo hook can run from a seed's git calls. */
const NO_HOOKS = path.join(tmpdir(), 'lemmata-no-hooks-dir-never-created');

/**
 * git with a fixed identity, no signing, no line-ending conversion, and nothing that runs a program
 * (no fsmonitor, no hooks, no system config); resolves stdout, rejects with stderr.
 */
export function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'git',
      [
        '-c', 'user.name=lemmata',
        '-c', 'user.email=lemmata@localhost',
        '-c', 'commit.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'core.fsmonitor=false',
        '-c', `core.hooksPath=${NO_HOOKS}`,
        ...args,
      ],
      { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `git ${args[0]} exited ${code}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? '');
  });
}

/**
 * Paths come from model output: only plain repo-relative posix paths (no absolute or drive paths, no
 * backslashes, no empty, `.` or `..` parts), so nothing is ever written or deleted outside a scratch repo.
 */
function assertSafe(paths: string[]): void {
  for (const p of paths) {
    const parts = p.split('/');
    if (
      p === '' ||
      p.includes('\\') ||
      /^[A-Za-z]:/.test(p) ||
      p.startsWith('/') ||
      parts.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')
    ) {
      throw new Error(`unsafe path ${JSON.stringify(p)}: must be a plain repo-relative path`);
    }
  }
}

/** A throwaway git repo under the OS temp dir holding `files` (path → content) in one commit. */
async function scratchRepo(files: Map<string, string>): Promise<string> {
  assertSafe([...files.keys()]);
  const dir = await mkdtemp(path.join(tmpdir(), 'lemmata-seed-'));
  await git(dir, ['init', '-q']);
  for (const [p, text] of files) {
    const abs = path.join(dir, ...p.split('/'));
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text, 'utf8');
  }
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
  return dir;
}

/** Unified diff (a/ b/ prefixes) taking each file from `before` to `after`; null means absent. */
export async function makePatch(files: FileChange[]): Promise<string> {
  assertSafe(files.map((f) => f.path));
  const dir = await scratchRepo(new Map(files.filter((f) => f.before !== null).map((f) => [f.path, f.before!])));
  try {
    for (const f of files) {
      const abs = path.join(dir, ...f.path.split('/'));
      if (f.after === null) await rm(abs, { force: true });
      else {
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, f.after, 'utf8');
      }
    }
    await git(dir, ['add', '-A']);
    return await git(dir, ['diff', '--cached', '--binary', '--no-renames']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const REGULAR = '(?:100644|100755)';
const UNSUPPORTED = new RegExp(
  [
    '^(?:old mode|new mode|rename from|rename to|copy from|copy to|similarity index|dissimilarity index) .*$',
    `^(?:new|deleted) file mode (?!${REGULAR}\\s*$).*$`,
    `^index \\S+\\.\\.\\S+ (?!${REGULAR}\\s*$).*$`,
    '^diff --git "',
  ].join('|'),
  'gim',
);

/**
 * What git itself reports for the patch (`git apply --summary`): any mode change, rename, copy, or a
 * create/delete with a non-regular mode (links 120000, submodules 160000) is refused. Complements the
 * header text check, which a differently spelled header could slip past.
 */
export async function gitSummaryProblems(cwd: string, patch: string): Promise<string[]> {
  const out = await git(cwd, ['apply', '--summary', '--binary', '-'], patch);
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !new RegExp(`^(?:create|delete) mode ${REGULAR} `).test(l))
    .map((l) => `unsupported file mode or header: ${l}`);
}

/**
 * Headers a seed may not use: renames, copies, mode changes, symlinks (120000), submodules (160000) and
 * quoted names. Seeds are plain content edits, new files and deletions of regular files.
 */
export function unsupportedHeaders(patch: string): string[] {
  return [...patch.matchAll(UNSUPPORTED)].map((m) => `unsupported file mode or header: ${m[0].trim()}`);
}

/** Repo-relative paths named in a patch's `diff --git` headers (both sides), in order, without duplicates. */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    for (const p of [m[1]!, m[2]!]) if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * The content of `paths` after applying `patch` to their HEAD versions in `root` (null: absent after).
 * Works in a throwaway repo, so the target's working tree is never touched. Throws when it does not apply.
 */
export async function patchedContents(root: string, patch: string, paths: string[]): Promise<Map<string, string | null>> {
  assertSafe(paths);
  const bad = [...unsupportedHeaders(patch), ...(await gitSummaryProblems(root, patch).catch((e: Error) => [e.message]))];
  if (bad.length > 0) throw new Error(bad.join('; '));
  const base = new Map<string, string>();
  for (const p of paths) {
    const text = await git(root, ['show', `HEAD:${p}`]).catch(() => null);
    if (text !== null) base.set(p, text);
  }
  const dir = await scratchRepo(base);
  try {
    try {
      await git(dir, ['apply', '--binary', '-'], patch);
    } catch (e) {
      throw new Error(`patch does not apply at HEAD: ${(e as Error).message}`);
    }
    const out = new Map<string, string | null>();
    for (const p of paths) {
      const abs = path.join(dir, ...p.split('/'));
      const st = await lstat(abs).catch(() => null);
      if (st === null) out.set(p, null);
      // Never follow a link out of the scratch repo, whatever the headers said.
      else if (!st.isFile()) throw new Error(`patched ${p} is not a regular file`);
      else out.set(p, await readFile(abs, 'utf8'));
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
