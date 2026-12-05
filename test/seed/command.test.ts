import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../../src/seed/command.js';
import { loadManifest, patchFile, saveManifest } from '../../src/seed/manifest.js';
import { fakeLlm } from '../helpers/fakeLlm.js';
import { skipTempFiles } from '../helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, '..', 'fixtures', 'sample-app');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const T = 180_000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}
function commit(root: string, msg: string): string {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', msg);
  return git(root, 'rev-parse', 'HEAD');
}
const cap = (n: number) => `export function pickCovers(clips: string[]): string[] {\n  return clips.slice(0, ${n});\n}\n`;
const conf = (n: number) => `export const limit = ${n};\nexport const other = 0;\n`;

type Shas = Record<'clean' | 'conflict' | 'gone' | 'docs' | 'big', string>;
function buildRepo(opts: { autocrlf?: boolean } = {}): { root: string; c: Shas } {
  const root = mkdtempSync(path.join(tmpdir(), 'lemmata-seedcmd-'));
  dirs.push(root);
  for (const f of ['package.json', 'tsconfig.json', 'src']) cpSync(path.join(fixture, f), path.join(root, f), { recursive: true, filter: skipTempFiles });
  symlinkSync(path.join(fixture, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  put(root, '.gitignore', 'node_modules\n.lemmata/tmp/\n');
  put(root, 'src/cap.ts', cap(40));
  put(root, 'src/conf.ts', conf(1));
  put(root, 'src/gone.ts', 'export const g = 1;\n');
  put(root, 'src/big.ts', 'export const big = 1;\n');
  put(root, 'src/util.js', 'export const u = 1;\n');
  put(root, 'tests/cap.test.ts', '// expects 40\n');
  put(root, '.lemmata/rules/demo.rules.yaml', 'SECRET RULE TEXT\n');
  put(root, 'tests/lemmata/demo/R-demo-001.test.ts', '// SECRET EVIDENCE\n');
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', opts.autocrlf === true ? 'true' : 'false');
  commit(root, 'init');
  put(root, 'src/cap.ts', cap(36));
  put(root, 'tests/cap.test.ts', '// expects 36 covers at most\n');
  const clean = commit(root, 'fix: cap covers at 36');
  put(root, 'src/conf.ts', conf(2));
  const conflict = commit(root, 'fix: limit is 2');
  put(root, 'src/conf.ts', conf(3));
  commit(root, 'feat: limit 3');
  put(root, 'src/gone.ts', 'export const g = 2;\n');
  const gone = commit(root, 'fix: g is 2');
  rmSync(path.join(root, 'src/gone.ts'));
  commit(root, 'remove gone');
  put(root, 'docs/x.md', 'docs\n');
  const docs = commit(root, 'docs only');
  put(root, 'src/big.ts', 'export const big = 2;\n');
  const big = commit(root, 'fix: big is 2');
  put(root, 'src/big.ts', `export const big = 3;\n// ${'x'.repeat(61_000)}\n`);
  commit(root, 'big grows');
  return { root, c: { clean, conflict, gone, docs, big } };
}
const id = (sha: string) => sha.slice(0, 8);
const aiAnswer = (files: { path: string; content: string }[], over: Record<string, unknown> = {}) => ({
  status: 'ok',
  reason: '',
  description: 'limit goes back to 1',
  files,
  ...over,
});

describe('runSeed', () => {
  it('a fix that reverses cleanly at HEAD becomes a reverse seed with no model call', async () => {
    const { root, c } = buildRepo();
    const llm = fakeLlm({});
    const r = await runSeed(root, [c.clean], {}, { llm });
    expect(r.exitCode).toBe(0);
    expect(r.summary).toContain(`${id(c.clean)} written (reverse)`);
    expect(llm.calls).toEqual([]);
    expect(readFileSync(patchFile(root, id(c.clean)), 'utf8')).toContain('-  return clips.slice(0, 36);');
    const [e] = await loadManifest(root);
    expect(e).toMatchObject({ id: id(c.clean), commit: c.clean, origin: 'reverse', status: 'draft', typecheck: 'passed', files: ['src/cap.ts'] });
    expect(e!.description).toBe('reverts fix: cap covers at 36');
    expect(r.summary).toContain('review .lemmata/seeds/seeds.yaml; set status: approved to use a seed');
  }, T);

  it('on a core.autocrlf=true checkout a reverse seed is the small LF diff, not a CRLF whole-file rewrite', async () => {
    const { root, c } = buildRepo({ autocrlf: true });
    const llm = fakeLlm({});
    const r = await runSeed(root, [c.clean], {}, { llm });
    expect(r.summary).toContain(`${id(c.clean)} written (reverse)`);
    expect(llm.calls).toEqual([]);
    const patch = readFileSync(patchFile(root, id(c.clean)), 'utf8');
    expect(patch).not.toContain('\r');
    expect(patch).toContain('-  return clips.slice(0, 36);');
    expect(patch).not.toContain('-export function pickCovers');
  }, T);

  it('writes .lemmata/seeds/.gitattributes so committed patches keep LF on Windows checkouts', async () => {
    const { root, c } = buildRepo();
    await runSeed(root, [c.clean], {}, { llm: fakeLlm({}) });
    expect(readFileSync(path.join(root, '.lemmata/seeds/.gitattributes'), 'utf8')).toBe('*.patch -text\n');
    git(root, 'add', '.lemmata/seeds');
    expect(git(root, 'check-attr', 'text', '--', `.lemmata/seeds/${id(c.clean)}.patch`)).toContain('text: unset');
  }, T);

  it('a fix that conflicts at HEAD is sent to the model with the diff, the test diff and HEAD files, never the rules', async () => {
    const { root, c } = buildRepo();
    const llm = fakeLlm({ [`seed:${id(c.conflict)}`]: aiAnswer([{ path: 'src/conf.ts', content: conf(1) }]) });
    const r = await runSeed(root, [c.conflict], {}, { llm });
    expect(r.summary).toContain(`${id(c.conflict)} written (ai)`);
    const user = llm.calls[0]!.user;
    expect(user).toContain('fix: limit is 2');
    expect(user).toContain('+export const limit = 2;');
    expect(user).toContain('export const limit = 3;');
    expect(user).not.toContain('SECRET RULE TEXT');
    expect(user).not.toContain('SECRET EVIDENCE');
    const [e] = await loadManifest(root);
    expect(e).toMatchObject({ origin: 'ai', status: 'draft', description: 'limit goes back to 1' });
    expect(readFileSync(patchFile(root, id(c.conflict)), 'utf8')).toContain('+export const limit = 1;');
  }, T);

  it('the fix commit\'s own test changes are sent as context', async () => {
    const { root, c } = buildRepo();
    // Force the AI path for the clean fix by making HEAD conflict: change the same line again.
    put(root, 'src/cap.ts', cap(35));
    commit(root, 'cap 35');
    const llm = fakeLlm({ [`seed:${id(c.clean)}`]: aiAnswer([{ path: 'src/cap.ts', content: cap(40) }]) });
    await runSeed(root, [c.clean], {}, { llm });
    expect(llm.calls[0]!.user).toContain('+// expects 36 covers at most');
  }, T);

  it('a model answer touching a file outside the allowed set gets one repair, then is reported failed', async () => {
    const { root, c } = buildRepo();
    const bad = aiAnswer([{ path: 'src/util.js', content: 'export const u = 2;\n' }]);
    const llm = fakeLlm({ [`seed:${id(c.conflict)}`]: bad, [`seed-repair:${id(c.conflict)}`]: bad });
    const r = await runSeed(root, [c.conflict], {}, { llm });
    expect(llm.calls.map((x) => x.label)).toEqual([`seed:${id(c.conflict)}`, `seed-repair:${id(c.conflict)}`]);
    expect(llm.calls[1]!.user).toContain('outside the allowed files: src/util.js');
    expect(r.summary).toMatch(new RegExp(`${id(c.conflict)} failed: .*outside the allowed files: src/util\\.js`));
    expect(await loadManifest(root)).toEqual([]);
    expect(existsSync(patchFile(root, id(c.conflict)))).toBe(false);
  }, T);

  it('a model path outside the allowed set is refused before any file is written (even .git/config)', async () => {
    const { root, c } = buildRepo();
    // Inert content: the test must never be able to run anything even if the guard is missing.
    const evil = aiAnswer([{ path: '.git/config', content: 'not a git config, never executable' }]);
    const llm = fakeLlm({ [`seed:${id(c.conflict)}`]: evil, [`seed-repair:${id(c.conflict)}`]: evil });
    const r = await runSeed(root, [c.conflict], {}, { llm });
    expect(llm.calls[1]!.user).toContain('outside the allowed files: .git/config');
    expect(r.summary).toContain('failed: outside the allowed files: .git/config');
  }, T);

  it('a model answer that removes an export the locked evidence imports is refused with a reason', async () => {
    const { root, c } = buildRepo();
    put(root, 'tests/lemmata/demo/R-demo-002.test.ts', "import { other } from '../../../src/conf';\nexport const o = other;\n");
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'evidence imports other');
    const drop = aiAnswer([{ path: 'src/conf.ts', content: 'export const limit = 1;\n' }]);
    const llm = fakeLlm({ [`seed:${id(c.conflict)}`]: drop, [`seed-repair:${id(c.conflict)}`]: drop });
    const r = await runSeed(root, [c.conflict], {}, { llm });
    expect(llm.calls[1]!.user).toContain('removes export other of src/conf.ts that the locked evidence imports');
    expect(r.summary).toContain('failed: removes export other');
  }, T);

  it('cannot from the model writes nothing and reports the reason', async () => {
    const { root, c } = buildRepo();
    const llm = fakeLlm({ [`seed:${id(c.conflict)}`]: aiAnswer([], { status: 'cannot', reason: 'the limit is now configurable' }) });
    const r = await runSeed(root, [c.conflict], {}, { llm });
    expect(r.summary).toContain(`${id(c.conflict)} cannot express: the limit is now configurable`);
    expect(await loadManifest(root)).toEqual([]);
  }, T);

  it('a fix whose only file was deleted at HEAD is cannot express without a model call', async () => {
    const { root, c } = buildRepo();
    const llm = fakeLlm({});
    const r = await runSeed(root, [c.gone], {}, { llm });
    expect(r.summary).toContain(`${id(c.gone)} cannot express: src/gone.ts no longer exists at HEAD`);
    expect(llm.calls).toEqual([]);
  }, T);

  it('a fix with one file gone at HEAD and one left asks the model for the one left and names the gone one', async () => {
    const { root } = buildRepo();
    put(root, 'src/left.ts', 'export const l = 1;\n');
    put(root, 'src/lost.ts', 'export const m = 1;\n');
    commit(root, 'add left and lost');
    put(root, 'src/left.ts', 'export const l = 2;\n');
    put(root, 'src/lost.ts', 'export const m = 2;\n');
    const mixed = commit(root, 'fix: l and m are 2');
    rmSync(path.join(root, 'src/lost.ts'));
    commit(root, 'remove lost');
    const llm = fakeLlm({ [`seed:${id(mixed)}`]: aiAnswer([{ path: 'src/left.ts', content: 'export const l = 1;\n' }]) });
    const r = await runSeed(root, [mixed], {}, { llm });
    expect(r.summary).toContain(`${id(mixed)} written (ai)`);
    expect(llm.calls).toHaveLength(1);
    const user = llm.calls[0]!.user;
    expect(user).toContain('--- src/left.ts');
    expect(user).not.toContain('--- src/lost.ts');
    expect(user).toMatch(/no longer exist at HEAD[^\n]*\n- src\/lost\.ts/);
    const [e] = await loadManifest(root);
    expect(e!.files).toEqual(['src/left.ts']);
    expect(readFileSync(patchFile(root, id(mixed)), 'utf8')).not.toContain('lost.ts');
  }, T);

  it('an approved entry is kept with its patch unchanged; --force replaces it', async () => {
    const { root, c } = buildRepo();
    await runSeed(root, [c.clean], {}, { llm: fakeLlm({}) });
    const [e] = await loadManifest(root);
    await saveManifest(root, [{ ...e!, status: 'approved' }]);
    writeFileSync(patchFile(root, id(c.clean)), 'hand edited\n');
    const r = await runSeed(root, [c.clean], {}, { llm: fakeLlm({}) });
    expect(r.summary).toContain(`${id(c.clean)} kept (approved)`);
    expect(readFileSync(patchFile(root, id(c.clean)), 'utf8')).toBe('hand edited\n');
    const forced = await runSeed(root, [c.clean], { force: true }, { llm: fakeLlm({}) });
    expect(forced.summary).toContain(`${id(c.clean)} written (reverse)`);
    expect((await loadManifest(root))[0]!.status).toBe('draft');
    expect(readFileSync(patchFile(root, id(c.clean)), 'utf8')).not.toBe('hand edited\n');
  }, T);

  it('a docs-only commit is no source changes', async () => {
    const { root, c } = buildRepo();
    const r = await runSeed(root, [c.docs], {}, { llm: fakeLlm({}) });
    expect(r.summary).toContain(`${id(c.docs)} no source changes`);
  }, T);

  it('a HEAD file over 60000 characters is reported too large without a model call', async () => {
    const { root, c } = buildRepo();
    const llm = fakeLlm({});
    const r = await runSeed(root, [c.big], {}, { llm });
    expect(r.summary).toContain(`${id(c.big)} failed: file too large: src/big.ts`);
    expect(llm.calls).toEqual([]);
  }, T);

  it('an unknown commit exits 2 before any model call', async () => {
    const { root } = buildRepo();
    const llm = fakeLlm({});
    const r = await runSeed(root, ['does-not-exist'], {}, { llm });
    expect(r.exitCode).toBe(2);
    expect(r.summary).toContain('does-not-exist');
    expect(llm.calls).toEqual([]);
  }, T);
});
