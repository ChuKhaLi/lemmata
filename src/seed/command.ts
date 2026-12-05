import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { isTestPath } from '../init/files.js';
import { applyReverse, commitSubject, createWorktree, isRepoTop, resolveCommit } from '../invert/git.js';
import type { CostMeter } from '../llm/meter.js';
import { CostCeilingError, type LlmClient } from '../llm/types.js';
import type { CliResult } from '../verify.js';
import { checkSeed, seedExclude } from './checks.js';
import { listSuites } from '../suites.js';
import { loadManifest, patchFile, saveManifest, seedsDir, type SeedEntry } from './manifest.js';
import { git, makePatch, type FileChange } from './patch.js';
import { seedScope } from './scope.js';
import { SEED_SYSTEM, SeedOutputSchema, seedRepairUser, seedUser, type SeedPromptContext } from './prompt.js';

const NL = String.fromCharCode(10);
/** Per-file cap on HEAD content sent to the model and on the content it returns. */
export const MAX_FILE_CHARS = 60_000;
const fail = (msg: string): CliResult => ({ exitCode: 2, summary: `lemmata: ${msg}${NL}` });
const show = (root: string, ref: string, p: string): Promise<string | null> => git(root, ['show', `${ref}:${p}`]).catch(() => null);

type Outcome =
  | { kind: 'written'; origin: SeedEntry['origin']; patch: string; description: string; typecheck: SeedEntry['typecheck']; subject: string; files: string[] }
  | { kind: 'cannot'; reason: string }
  | { kind: 'failed'; reason: string };


/**
 * The plain reverse of the fix, when it applies at HEAD (same function invert uses), as a forward patch.
 * Taken from git's index (`apply --3way` updates it), never from files on disk: a worktree checked out with
 * core.autocrlf=true has CRLF files, and reading them would turn every seed into a whole-file rewrite.
 * Nothing is read from the working tree, so no link is ever followed; checkSeed refuses link modes.
 */
async function reverseSeed(root: string, srcDiff: string, paths: string[]): Promise<string | null> {
  const wt = await createWorktree(root, 'HEAD');
  try {
    if (!(await applyReverse(wt.dir, srcDiff)).ok) return null;
    const patch = await git(wt.dir, ['diff', '--cached', '--binary', '--no-renames', 'HEAD', '--', ...paths]);
    return patch.trim() === '' ? null : patch;
  } finally {
    await wt.cleanup().catch(() => undefined);
  }
}

async function seedOne(
  root: string,
  sha: string,
  ctxOpts: { exts: string[]; exclude: string[]; evidenceDirs?: string[]; tsconfig?: string | null },
  llm: () => LlmClient,
): Promise<Outcome | 'no-source'> {
  const id = sha.slice(0, 8);
  const { srcDiff, paths, allowed, gone } = await seedScope(root, sha, ctxOpts);
  if (srcDiff === '') return 'no-source';
  if (allowed.length === 0) return { kind: 'cannot', reason: `${gone.join(', ')} no longer exist${gone.length === 1 ? 's' : ''} at HEAD` };

  const subject = await commitSubject(root, sha);
  const reversed = await reverseSeed(root, srcDiff, paths);
  if (reversed !== null) {
    const chk = await checkSeed(root, reversed, allowed, ctxOpts);
    if (chk.ok) return { kind: 'written', origin: 'reverse', patch: reversed, description: `reverts ${subject}`, typecheck: chk.typecheck, subject, files: allowed };
  }

  const files: { path: string; content: string }[] = [];
  for (const p of allowed) {
    const text = (await show(root, 'HEAD', p)) ?? '';
    if (text.length > MAX_FILE_CHARS) return { kind: 'failed', reason: `file too large: ${p}` };
    files.push({ path: p, content: text });
  }
  const parent = `${sha}^`;
  const tests = (await git(root, ['diff', '--name-only', '-z', '--no-renames', parent, sha])).split('\0').filter((p) => p && isTestPath(p));
  const ctx: SeedPromptContext = {
    subject,
    message: await git(root, ['log', '-1', '--format=%B', sha]),
    sourceDiff: srcDiff,
    testDiff: tests.length > 0 ? await git(root, ['diff', '--no-renames', parent, sha, '--', ...tests]) : '',
    files,
    gone,
  };

  type Attempt = { kind: 'cannot'; reason: string } | { kind: 'problems'; problems: string[] } | { kind: 'ok'; patch: string; typecheck: SeedEntry['typecheck']; description: string };
  const attempt = async (answer: { status: string; reason: string; description: string; files: { path: string; content: string }[] }): Promise<Attempt> => {
    if (answer.status === 'cannot') return { kind: 'cannot', reason: answer.reason || 'the model could not express the bug at HEAD' };
    const problems: string[] = [];
    // Model paths are checked against the allowed set before anything is written anywhere.
    for (const f of answer.files) if (!allowed.includes(f.path)) problems.push(`outside the allowed files: ${f.path}`);
    for (const f of answer.files) if (f.content.length > MAX_FILE_CHARS) problems.push(`file too large: ${f.path}`);
    if (problems.length > 0) return { kind: 'problems', problems };
    let patch = '';
    try {
      const changes: FileChange[] = [];
      for (const f of answer.files) changes.push({ path: f.path, before: await show(root, 'HEAD', f.path), after: f.content });
      patch = await makePatch(changes);
    } catch (e) {
      return { kind: 'problems', problems: [(e as Error).message] };
    }
    const chk = await checkSeed(root, patch, allowed, ctxOpts);
    return chk.ok ? { kind: 'ok', patch, typecheck: chk.typecheck, description: answer.description } : { kind: 'problems', problems: chk.problems };
  };

  const first = await llm().call({ label: `seed:${id}`, system: SEED_SYSTEM, user: seedUser(ctx), schema: SeedOutputSchema });
  let res = await attempt(first.data);
  if (res.kind === 'problems') {
    const repair = await llm().call({
      label: `seed-repair:${id}`,
      system: SEED_SYSTEM,
      user: seedRepairUser(ctx, first.data.files, res.problems),
      schema: SeedOutputSchema,
    });
    res = await attempt(repair.data);
  }
  if (res.kind === 'cannot') return { kind: 'cannot', reason: res.reason };
  if (res.kind === 'problems') return { kind: 'failed', reason: res.problems.join('; ') };
  return {
    kind: 'written',
    origin: 'ai',
    patch: res.patch,
    description: res.description.trim() || `brings back what ${subject} fixed`,
    typecheck: res.typecheck,
    subject,
    files: allowed,
  };
}

/**
 * Turn fix commits into draft seeds: patches that bring each old bug back at HEAD, for the user to review
 * in .lemmata/seeds/seeds.yaml. The model never sees rules, specs, contracts or evidence.
 */
export async function runSeed(
  root: string,
  commits: string[],
  opts: { force?: boolean },
  deps: { llm: LlmClient | (() => LlmClient); meter?: CostMeter },
): Promise<CliResult> {
  if (commits.length === 0) return fail('seed needs at least one commit');
  try {
    if (!(await isRepoTop(root))) return fail(`${root} is not the top level of a git repository`);
    const config = await loadConfig(root);
    const shas: string[] = [];
    for (const c of commits) {
      try {
        shas.push(await resolveCommit(root, c));
      } catch {
        return fail(`commit "${c}" does not resolve to a commit in this repository`);
      }
    }
    const manifest = await loadManifest(root);
    const ctxOpts = {
      exts: config.init.sourceExtensions,
      exclude: seedExclude(config),
      evidenceDirs: listSuites(config).map((x) => x.evidenceDir),
      tsconfig: config.verify.tsconfig,
    };
    let client: LlmClient | null = null;
    const llm = (): LlmClient => (client ??= typeof deps.llm === 'function' ? deps.llm() : deps.llm);

    const lines: string[] = [];
    for (const sha of shas) {
      const id = sha.slice(0, 8);
      const existing = manifest.find((e) => e.id === id);
      if (existing && existing.status !== 'draft' && opts.force !== true) {
        lines.push(`${id} kept (${existing.status})`);
        continue;
      }
      let out: Outcome | 'no-source';
      try {
        out = await seedOne(root, sha, ctxOpts, llm);
      } catch (e) {
        if (e instanceof CostCeilingError) throw e;
        out = { kind: 'failed', reason: (e as Error).message.split(NL)[0] ?? 'error' };
      }
      if (out === 'no-source') lines.push(`${id} no source changes`);
      else if (out.kind === 'cannot') lines.push(`${id} cannot express: ${out.reason}`);
      else if (out.kind === 'failed') lines.push(`${id} failed: ${out.reason}`);
      else {
        await mkdir(seedsDir(root), { recursive: true });
        // Patches must stay byte-exact (LF) when committed and checked out with core.autocrlf=true.
        await writeFile(path.join(seedsDir(root), '.gitattributes'), '*.patch -text\n', 'utf8');
        await writeFile(patchFile(root, id), out.patch, 'utf8');
        const entry: SeedEntry = {
          id,
          commit: sha,
          subject: out.subject,
          files: out.files,
          description: out.description,
          origin: out.origin,
          status: 'draft',
          typecheck: out.typecheck,
          createdAt: new Date().toISOString(),
        };
        const i = manifest.findIndex((e) => e.id === id);
        if (i >= 0) manifest[i] = entry;
        else manifest.push(entry);
        await saveManifest(root, manifest);
        lines.push(`${id} written (${out.origin})`);
      }
    }
    return {
      exitCode: 0,
      summary:
        [
          ...lines,
          ...(deps.meter ? [`cost: $${deps.meter.spentUsd.toFixed(2)}`] : []),
          'review .lemmata/seeds/seeds.yaml; set status: approved to use a seed',
        ].join(NL) + NL,
    };
  } catch (e) {
    return fail((e as Error).message);
  }
}
