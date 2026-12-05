import { realpathSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JUDGE_SOURCE, NORM_SOURCE, runtimeFiles } from '../../src/adapters/witnessSink.js';

const h = {
  split: (s: string, sep: string) => s.split(sep),
  indexOf: (s: string, x: string) => s.indexOf(x),
  slice: (s: string, a: number, b?: number) => s.slice(a, b),
  exec: (re: RegExp, s: string) => re.exec(s),
  replace: (s: string, re: RegExp, r: string) => s.replace(re, r),
  lower: (s: string) => s.toLowerCase(),
  decode: decodeURIComponent,
};

type Ctx = { sink: string[]; runtime: string[]; test: string | null; fold: boolean };
const load = new Function(`${NORM_SOURCE}\n${JUDGE_SOURCE}\nreturn { norm, judge };`)() as {
  norm: (p: string, fold: boolean, h: unknown) => string;
  judge: (stack: string, ctx: Ctx, h: unknown) => { ok: boolean; why?: string; caller: string | null };
};
const ctx = (over: Partial<Ctx> = {}): Ctx => ({
  sink: ['c:/r/.lemmata-setup-x.mjs'],
  runtime: ['f:/sp/dist/runtime/witness.js'],
  test: 'f:/r/test/a.test.ts',
  fold: true,
  ...over,
});
const stack = (...frames: string[]): string => ['Error', ...frames.map((f) => `    at ${f}:1:1`)].join('\n');
const SINK = 'C:/r/.lemmata-setup-x.mjs';
const RT = 'file:///F:/sp/dist/runtime/witness.js';

describe('judge', () => {
  it('accepts sink -> runtime -> test', () => {
    expect(load.judge(stack(SINK, RT, 'F:/r/test/a.test.ts'), ctx(), h)).toEqual({ ok: true, caller: 'f:/r/test/a.test.ts' });
  });
  it('refuses a direct sink call from a module', () => {
    expect(load.judge(stack(SINK, 'F:/r/src/app.ts'), ctx(), h)).toEqual({ ok: false, why: 'caller', caller: 'f:/r/src/app.ts' });
  });
  it('refuses runtime called from a helper', () => {
    const r = load.judge(stack(SINK, RT, 'F:/r/test/helpers/h.ts', 'F:/r/test/a.test.ts'), ctx(), h);
    expect(r).toEqual({ ok: false, why: 'caller', caller: 'f:/r/test/helpers/h.ts' });
  });
  it('refuses another evidence file', () => {
    expect(load.judge(stack(SINK, RT, 'F:/r/test/b.test.ts'), ctx(), h).why).toBe('caller');
  });
  it('with no running test', () => {
    expect(load.judge(stack(SINK, RT, 'F:/r/test/a.test.ts'), ctx({ test: null }), h).why).toBe('outside-test');
  });
  it('with no parsable frame', () => {
    expect(load.judge('Error', ctx(), h)).toEqual({ ok: false, why: 'caller', caller: null });
  });
});

describe('judge fails closed', () => {
  const head = `Error\n    at ${SINK}:1:1\n    at ${RT}:1:1\n`;
  const tail = '    at F:/r/test/a.test.ts:1:1';
  it('refuses an eval frame after the runtime frame', () => {
    const r = load.judge(`${head}    at eval (eval at make (F:/r/src/forge.ts:2:3), <anonymous>:1:1)\n${tail}`, ctx(), h);
    expect(r.ok).toBe(false);
    expect(r.why).toBe('caller');
  });
  it('refuses anonymous frames between runtime and test', () => {
    for (const line of ['    at <anonymous>', '    at new Promise (<anonymous>)']) {
      expect(load.judge(`${head}${line}\n${tail}`, ctx(), h)).toEqual({ ok: false, why: 'caller', caller: null });
    }
  });
  it('accepts two runtime frames then the test', () => {
    expect(load.judge(`${head}    at ${RT}:2:2\n${tail}`, ctx(), h).ok).toBe(true);
  });
  it('does not look past the caller frame', () => {
    expect(load.judge(`${head}${tail}\n    at <anonymous>`, ctx(), h).ok).toBe(true);
  });
});

describe('norm', () => {
  it('does not percent-decode plain paths', () => {
    expect(load.norm('F:/r/test/%61.test.ts', true, h)).toBe('f:/r/test/%61.test.ts');
    const r = load.judge(stack(SINK, RT, 'F:/r/test/%61.test.ts'), ctx(), h);
    expect(r).toEqual({ ok: false, why: 'caller', caller: 'f:/r/test/%61.test.ts' });
  });
  it('unifies spellings', () => {
    for (const p of ['file:///F:/a%20b/x.ts', 'F:\\a b\\x.ts', 'f:/a b/x.ts']) expect(load.norm(p, true, h)).toBe('f:/a b/x.ts');
    expect(load.norm('/Home/A/x.ts', false, h)).toBe('/Home/A/x.ts');
    expect(load.norm('file:///Home/A/x.ts', false, h)).toBe('/Home/A/x.ts');
  });
  it('is not fooled by a replaced global decodeURIComponent', () => {
    const g = globalThis as { decodeURIComponent: (s: string) => string };
    const orig = g.decodeURIComponent;
    g.decodeURIComponent = () => 'f:/r/test/a.test.ts';
    try {
      expect(load.norm('file:///F:/x/forged.ts', true, h)).toBe('f:/x/forged.ts');
    } finally {
      g.decodeURIComponent = orig;
    }
  });
  it('parses parentheses in paths', () => {
    const s = 'Error\n    at fn (C:\\Program Files (x86)\\r\\a.test.ts:3:4)';
    const r = load.judge(s, ctx({ sink: [], runtime: [], test: 'c:/program files (x86)/r/a.test.ts' }), h);
    expect(r.caller).toBe('c:/program files (x86)/r/a.test.ts');
  });
});

describe('runtimeFiles', () => {
  it('lists the repo dist witness once in real form', () => {
    const repo = path.resolve(__dirname, '..', '..');
    const want = realpathSync.native(path.join(repo, 'dist', 'runtime', 'witness.js'));
    const got = runtimeFiles(path.join(repo, 'test', 'fixtures', 'l3-app'));
    const fold = (p: string): string => p.toLowerCase();
    expect(got.filter((p) => fold(p) === fold(want))).toHaveLength(1);
  });
  it('also lists the spelled node_modules/lemmata path (createRequire resolves the symlink)', () => {
    const repo = path.resolve(__dirname, '..', '..');
    const root = path.join(repo, 'test', 'fixtures', 'l3-app');
    const spelled = path.join(root, 'node_modules', 'lemmata', 'dist', 'runtime', 'witness.js');
    const fold = (p: string): string => p.toLowerCase();
    expect(runtimeFiles(root).filter((p) => fold(p) === fold(spelled))).toHaveLength(1);
  });
});
