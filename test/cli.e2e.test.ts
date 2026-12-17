import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { skipTempFiles } from './helpers/fixtureFilter.js';

const fixture = path.resolve(__dirname, 'fixtures/sample-app');
const cli = path.resolve(__dirname, '../dist/cli.js');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function copy(withModules = true): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-'));
  dirs.push(dir);
  for (const f of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src', 'tests', '.lemmata']) {
    cpSync(path.join(fixture, f), path.join(dir, f), { recursive: true, filter: skipTempFiles });
  }
  if (withModules) symlinkSync(path.join(fixture, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}
const run = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args, '--root', dir], { encoding: 'utf8' });
const report = (dir: string) => readFileSync(path.join(dir, '.lemmata/reports/demo.md'), 'utf8');
const row = (md: string, id: string) => md.split('\n').find((l) => l.startsWith(`| ${id} `)) ?? '';
const edit = (file: string, fn: (s: string) => string) => writeFileSync(file, fn(readFileSync(file, 'utf8')));
const NL = String.fromCharCode(10);
const T = 180_000;

describe('lemmata CLI', () => {
  it('no lock -> exit 1, both rules red not-locked', () => {
    const dir = copy();
    const r = run(dir, 'verify');
    expect(r.status).toBe(1);
    const md = report(dir);
    for (const id of ['R-demo-001', 'R-demo-002']) {
      expect(row(md, id)).toContain('🔴');
      expect(row(md, id)).toContain('not-locked');
    }
  }, T);

  it('lock --accept prints count; money rule red at L2/L3, normal rule yellow witness-not-hit', () => {
    const dir = copy();
    const l = run(dir, 'lock', '--accept');
    expect(l.status).toBe(0);
    expect(l.stdout).toMatch(/Locked \d+ files/);
    const r = run(dir, 'verify');
    expect(r.status).toBe(1);
    const md = report(dir);
    expect(row(md, 'R-demo-001')).toContain('🔴');
    expect(row(md, 'R-demo-001')).toContain('L2 / L3');
    expect(row(md, 'R-demo-002')).toContain('🟡');
    expect(row(md, 'R-demo-002')).toContain('witness-not-hit');
    expect(r.stdout).toContain('BLOCKED');
  }, T);

  it('target_level L2 on money rule -> R-demo-001 green', () => {
    const dir = copy();
    edit(path.join(dir, '.lemmata/rules/demo.rules.yaml'), (s) =>
      s.replace('    witness: null', '    target_level: L2' + NL + '    witness: null'),
    );
    run(dir, 'lock', '--accept');
    run(dir, 'verify');
    expect(row(report(dir), 'R-demo-001')).toContain('🟢');
  }, T);

  it('editing evidence after locking -> red lock:modified', () => {
    const dir = copy();
    run(dir, 'lock', '--accept');
    edit(path.join(dir, 'tests/lemmata/cap.test.ts'), (s) => s + NL + '// tampered' + NL);
    expect(run(dir, 'verify').status).toBe(1);
    const md = report(dir);
    expect(row(md, 'R-demo-001')).toContain('🔴');
    expect(md).toContain('lock:modified');
  }, T);

  it('broken pickCovers -> test-failed red', () => {
    const dir = copy();
    edit(path.join(dir, 'src/cap.ts'), (s) => s.replace('clips.slice(0, 36)', 'clips.slice(0, 40)'));
    run(dir, 'lock', '--accept');
    expect(run(dir, 'verify').status).toBe(1);
    const md = report(dir);
    expect(row(md, 'R-demo-001')).toContain('test-failed');
    expect(row(md, 'R-demo-001')).toContain('🔴');
  }, T);

  it('it.skip in evidence, re-locked -> red cheat:skip', () => {
    const dir = copy();
    edit(path.join(dir, 'tests/lemmata/cap.test.ts'), (s) => s.replace("it('keeps order", "it.skip('keeps order"));
    run(dir, 'lock', '--accept');
    expect(run(dir, 'verify').status).toBe(1);
    expect(row(report(dir), 'R-demo-002')).toContain('cheat:skip');
    expect(row(report(dir), 'R-demo-002')).toContain('🔴');
  }, T);

  it('no node_modules -> exit 2, stderr names the missing tool, no report', () => {
    const dir = copy(false);
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/typescript|vitest/i);
    expect(existsSync(path.join(dir, '.lemmata/reports'))).toBe(false);
  }, T);

  it('invalid rules file -> exit 2, stderr names file, no report', () => {
    const dir = copy();
    writeFileSync(path.join(dir, '.lemmata/rules/demo.rules.yaml'), 'spec: x' + NL + 'rules: 5' + NL);
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('demo.rules.yaml');
    expect(existsSync(path.join(dir, '.lemmata/reports'))).toBe(false);
  }, T);

  it('invalid lock file -> exit 2, stderr names lock.json, no report', () => {
    const dir = copy();
    writeFileSync(path.join(dir, '.lemmata/lock.json'), '{nope');
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('lock.json');
    expect(existsSync(path.join(dir, '.lemmata/reports'))).toBe(false);
  }, T);

  it('a non-evidence test file whose path contains the evidence path never runs', () => {
    const dir = copy();
    run(dir, 'lock', '--accept');
    const before = run(dir, 'verify');
    const beforeMd = report(dir);
    const d = path.join(dir, 'tests/extra/tests/lemmata');
    mkdirSync(d, { recursive: true });
    writeFileSync(
      path.join(d, 'cap.test.ts'),
      [
        "import { it, expect } from 'vitest';",
        "import { witness } from 'lemmata/witness';",
        "it('ok [R-demo-002]', () => { witness('R-demo-002'); expect(1).toBe(1); });",
        '',
      ].join(NL),
    );
    const r = run(dir, 'verify');
    // The include is exactly the evidence files; had it run, the run would be rejected (exit 2).
    expect(before.status).toBe(1);
    expect(r.status).toBe(before.status);
    expect(row(report(dir), 'R-demo-002')).toBe(row(beforeMd, 'R-demo-002'));
    expect(row(report(dir), 'R-demo-002')).toContain('witness-not-hit');
  }, T);

  it('unhandled error in code under test -> exit 2, not green', () => {
    const dir = copy();
    edit(path.join(dir, '.lemmata/rules/demo.rules.yaml'), (s) =>
      s.replace('    witness: null', '    target_level: L2' + NL + '    witness: null'),
    );
    run(dir, 'lock', '--accept');
    expect(run(dir, 'verify').status).toBe(0);
    writeFileSync(
      path.join(dir, 'src/cap.ts'),
      [
        'export function pickCovers(clips: string[]): string[] {',
        "  Promise.reject(new Error('boom: unhandled in code under test'));",
        '  return clips.slice(0, 36);',
        '}',
        '',
      ].join(NL),
    );
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/boom/);
  }, T);

  it('witness() called from production code does not count and is a cheat on the rules reaching it', () => {
    const dir = copy();
    run(dir, 'lock', '--accept');
    writeFileSync(
      path.join(dir, 'src/cap.ts'),
      [
        "import { witness } from 'lemmata/witness';",
        'export function pickCovers(clips: string[]): string[] {',
        "  witness('R-demo-002');",
        '  return clips.slice(0, 36);',
        '}',
        '',
      ].join(NL),
    );
    run(dir, 'verify');
    const md = report(dir);
    // Production code a test reaches may not load the test runtime or call witness().
    expect(row(md, 'R-demo-002')).toContain('🔴');
    expect(row(md, 'R-demo-002')).toContain('cheat:helper-registers-test');
    // The run-time sink refuses the call from src/cap.ts, which fails the tests reaching it.
    expect(row(md, 'R-demo-002')).toContain('test-failed');
    expect(row(md, 'R-demo-002')).toContain('cheat:runtime-refused-witness(caller)');
  }, T);

  it('zero evidence files -> summary warns', () => {
    const dir = copy();
    rmSync(path.join(dir, 'tests/lemmata'), { recursive: true });
    const r = run(dir, 'verify');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('WARNING: no evidence files under tests/lemmata');
  }, T);

  it('duplicate specId across rule sets -> exit 2 naming both files', () => {
    const dir = copy();
    cpSync(path.join(dir, '.lemmata/rules/demo.rules.yaml'), path.join(dir, '.lemmata/rules/other.rules.yaml'));
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('demo.rules.yaml');
    expect(r.stderr).toContain('other.rules.yaml');
  }, T);

  it.each([
    [['bogus']],
    [['lock', '--bogus']],
    [['lock', '--allow-changes']],
    [['verify', '--nope']],
    [['verify', '--accept-timeouts']],
    [['conformance', 'draft']],
    [['conformance', 'bogus']],
  ])('usage error %j -> exit 2', (args) => {
    const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });

  it('verify --accept-timeouts without --cache -> exit 2 naming --cache, before any run', () => {
    const r = spawnSync(process.execPath, [cli, 'verify', '--accept-timeouts', '--root', copy(false)], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toBe('lemmata: --accept-timeouts only applies with --cache\n');
  });

  it.each([
    [['--accept'], 'lemmata: --check-superseded writes proposals only; run it without --accept\n'],
    [['--allow-changes'], 'lemmata: --allow-changes only applies with --accept\n'],
    [['--keep-drafts'], 'lemmata: --keep-drafts only applies with --accept\n'],
  ])('lock --check-superseded %j -> exit 2 usage error, nothing run', (extra, stderr) => {
    const dir = copy(false);
    const r = run(dir, 'lock', '--check-superseded', ...extra);
    expect(r.status).toBe(2);
    expect(r.stderr).toBe(stderr);
    expect(existsSync(path.join(dir, '.lemmata/drafts'))).toBe(false);
  });

  it('lock --accept --allow-changes parses (no drafts -> plain accept)', () => {
    const dir = copy();
    const r = run(dir, 'lock', '--accept', '--allow-changes');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Locked \d+ files/);
  }, T);

  it('lock --accept --spec with an unknown specId -> exit 2 naming it', () => {
    const r = run(copy(), 'lock', '--accept', '--spec', 'nope-spec');
    expect(r.status).toBe(2);
    expect(r.stderr + r.stdout).toContain('nope-spec');
  }, T);

  it('lock with an unpriced model -> exit 2 naming the price, no drafts', () => {
    const dir = copy();
    mkdirSync(path.join(dir, 'docs/superpowers/specs'), { recursive: true });
    cpSync(path.join(__dirname, 'fixtures/sp-repo/docs/superpowers/specs'), path.join(dir, 'docs/superpowers/specs'), { recursive: true });
    // Force the API backend: auto would pick claude-code here and spawn the real CLI.
    writeFileSync(path.join(dir, '.lemmata/config.yaml'), 'model: foo' + NL + 'llmBackend: api' + NL);
    const r = run(dir, 'lock');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/no price for model foo/);
    expect(existsSync(path.join(dir, '.lemmata/drafts'))).toBe(false);
  }, T);

  it('--help exits 0', () => {
    const r = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('verify');
    expect(r.stdout).toContain('init');
    expect(r.stdout).toContain('invert');
  });

  it('no rule sets -> exit 2', () => {
    const dir = copy();
    rmSync(path.join(dir, '.lemmata/rules'), { recursive: true });
    const r = run(dir, 'verify');
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/no rule sets/);
  }, T);
});

describe('lemmata check-plan CLI', () => {
  it('no locked rules -> exit 2 with the not-locked message, before any client is built', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-plan-'));
    dirs.push(dir);
    cpSync(path.resolve(__dirname, 'fixtures/sp-repo'), dir, { recursive: true, filter: skipTempFiles });
    // An unpriced model would make client creation throw; the lock check must come first.
    mkdirSync(path.join(dir, '.lemmata'), { recursive: true });
    writeFileSync(path.join(dir, '.lemmata/config.yaml'), 'model: foo' + NL + 'llmBackend: api' + NL);
    const r = spawnSync(process.execPath, [cli, 'check-plan', '--root', dir], {
      encoding: 'utf8',
      env: { ...process.env, ANTHROPIC_API_KEY: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not locked; run lemmata lock --accept');
    expect(r.stderr).not.toMatch(/no price for model/);
    expect(existsSync(path.join(dir, '.lemmata/reports'))).toBe(false);
  }, T);
});

describe('lemmata evidence CLI', () => {
  it('an unknown option is a usage error -> exit 2', () => {
    const r = spawnSync(process.execPath, [cli, 'evidence', '--bogus'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  }, T);

  it('no locked rules -> exit 2 with the not-locked message, before any client is built', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-ev-'));
    dirs.push(dir);
    cpSync(path.resolve(__dirname, 'fixtures/sp-repo'), dir, { recursive: true, filter: skipTempFiles });
    mkdirSync(path.join(dir, '.lemmata'), { recursive: true });
    writeFileSync(path.join(dir, '.lemmata/config.yaml'), 'model: foo' + NL + 'llmBackend: api' + NL);
    const r = spawnSync(process.execPath, [cli, 'evidence', '--root', dir], {
      encoding: 'utf8',
      env: { ...process.env, ANTHROPIC_API_KEY: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not locked; run lemmata lock --accept');
    expect(r.stderr).not.toMatch(/no price for model/);
    expect(existsSync(path.join(dir, '.lemmata/drafts'))).toBe(false);
  }, T);

  it('--suite with an unknown name -> exit 2 naming the known suites', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lemmata-e2e-ev-'));
    dirs.push(dir);
    cpSync(path.resolve(__dirname, 'fixtures/sp-repo'), dir, { recursive: true, filter: skipTempFiles });
    const r = spawnSync(process.execPath, [cli, 'evidence', '--suite', 'nope', '--root', dir], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown suite "nope"; known suites: main');
  }, T);
});
