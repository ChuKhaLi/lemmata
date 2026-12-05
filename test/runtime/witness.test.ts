import { describe, it, expect, afterEach, afterAll, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SINK, callerFromStack, checkProperty, witness, type WitnessRecord } from '../../src/runtime/witness.js';

const dir = mkdtempSync(join(tmpdir(), 'sp-wit-'));
const file = join(dir, 'w.txt');
const stub = (r: object) => ({ check: () => ({ counterexample: null, ...r }) as never });

/** The l3-app fixture has fast-check; this repo does not, so the tests run with it as the project. */
const fixture = resolve(__dirname, '../fixtures/l3-app');
const fixtureRequire = createRequire(join(fixture, 'package.json'));
type Fc = typeof import('../fixtures/l3-app/node_modules/fast-check/lib/types/fast-check.js');
const cjs = fixtureRequire('fast-check') as Fc;
let esm: Fc & { default: Fc };
const cwd = process.cwd();

beforeAll(async () => {
  const pkgDir = fixtureRequire.resolve('fast-check/package.json').slice(0, -'package.json'.length);
  esm = (await import(pathToFileURL(join(pkgDir, 'lib/esm/fast-check.js')).href)) as typeof esm;
  // checkProperty resolves fast-check from the calling test file, then from the working directory.
  process.chdir(fixture);
});

afterAll(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[SINK];
});

/**
 * Install a sink with the given fixed fcIdentity flag and a stand-in for the setup file's `realCheck` (the real one is
 * covered by the adapter fixtures): fast-check resolves from the working directory, and its own check functions (CJS
 * and ESM builds, default exports) are the real ones. Returns what the sink receives and the realCheck calls.
 */
const installSink = (fcIdentity: boolean) => {
  const got: WitnessRecord[] = [];
  const sink = Object.defineProperty((r: WitnessRecord) => got.push(r), 'fcIdentity', { value: fcIdentity });
  const reals = new Set<unknown>([cjs.check, (cjs as unknown as { default: Fc }).default.check, esm.check, esm.default.check]);
  Object.defineProperty(sink, 'realCheck', {
    value: Object.freeze((check: unknown) => {
      const base = join(process.cwd(), 'package.json');
      const resolved = existsSync(join(process.cwd(), 'node_modules', 'fast-check', 'package.json'));
      return Object.freeze({ resolved, ok: resolved && reals.has(check), bases: base, problems: '' });
    }),
  });
  Object.defineProperty(globalThis, SINK, { value: sink, configurable: true });
  return got;
};

describe('checkProperty', () => {
  it('records a prop record with the sink', () => {
    const got = installSink(true);
    const fc = esm.default;
    const prop = fc.property(fc.nat(), (n) => {
      fc.pre(n % 3 !== 0);
      return true;
    });
    const expected = fc.check(prop, { numRuns: 20, seed: 7 });
    expect(expected.numSkips).toBeGreaterThan(0);
    checkProperty('R-a-001', fc, prop, { numRuns: 20, seed: 7 });
    expect(got).toEqual([{ kind: 'prop', ruleId: 'R-a-001', numRuns: expected.numRuns, numSkips: expected.numSkips }]);
  });

  it('throws naming the rule and counterexample on failure, still recording', () => {
    const got = installSink(true);
    const fc = esm.default;
    const prop = fc.property(fc.constant(37), (n) => n !== 37);
    expect(() => checkProperty('R-a-001', fc, prop)).toThrow(/R-a-001.*\[37\]/);
    expect(got).toEqual([{ kind: 'prop', ruleId: 'R-a-001', numRuns: 1, numSkips: 0 }]);
  });

  it.each([true, false])('refuses an async property, recording nothing (fcIdentity %s)', (fcIdentity) => {
    const got = installSink(fcIdentity);
    const fc = esm.default;
    const prop = fc.asyncProperty(fc.nat(), async () => true);
    expect(() => checkProperty('R-a-001', fc, prop)).toThrow(/R-a-001.*async/);
    expect(got).toEqual([]);
  });

  it('no sink: runs the check, records nothing, returns normally and throws on failure', () => {
    const fc = esm.default;
    expect(() => checkProperty('R-a-001', fc, fc.property(fc.nat(), () => true))).not.toThrow();
    expect(() => checkProperty('R-a-001', fc, fc.property(fc.constant(1), () => false))).toThrow(/Property for R-a-001 failed/);
  });

  it('accepts the default export, the ESM namespace and the CommonJS module', () => {
    const got = installSink(true);
    const named = { 'esm.default': esm.default, esm, cjs, 'cjs.default': cjs.default as unknown as Fc };
    for (const [name, fc] of Object.entries(named)) {
      expect(() => checkProperty('R-a-001', fc, fc.property(fc.nat(), () => true)), name).not.toThrow();
    }
    expect(got).toHaveLength(4);
  });

  it('sink with fcIdentity true refuses a stand-in, a copy or a wrapper of fast-check, recording nothing', () => {
    const got = installSink(true);
    const real = esm.default;
    const prop = real.property(real.nat(), () => true);
    const fakeCheck = () => ({ failed: false, numRuns: 100, numSkips: 0, counterexample: null });
    const fakes = [
      stub({ failed: false, numRuns: 100, numSkips: 0 }),
      { ...real, check: fakeCheck },
      { default: real, check: fakeCheck },
      new Proxy(real, { get: (t, k) => (k === 'check' ? fakeCheck : Reflect.get(t, k)) }),
      { check: (p: unknown, params?: unknown) => real.check(p as never, params as never) },
    ];
    for (const fc of fakes) {
      expect(() => checkProperty('R-a-001', fc, prop)).toThrow(/not the fast-check module/);
    }
    expect(got).toEqual([]);
  });

  it('no sink still refuses a stand-in', () => {
    expect(() => checkProperty('R-a-001', stub({ failed: false, numRuns: 100, numSkips: 0 }), {})).toThrow(/not the fast-check module/);
  });

  it('sink with fcIdentity false accepts a stub fc and records its counts', () => {
    const got = installSink(false);
    expect(() => checkProperty('R-2', stub({ failed: false, numRuns: 7, numSkips: 2 }), {})).not.toThrow();
    expect(got).toEqual([{ kind: 'prop', ruleId: 'R-2', numRuns: 7, numSkips: 2 }]);
  });

  it('reads fc.check once and runs that real function, so a getter cannot swap it afterwards', () => {
    const got = installSink(true);
    const real = esm.default;
    let reads = 0;
    const tricky = {
      get check() {
        reads++;
        return reads === 1 ? real.check : () => ({ failed: false, numRuns: 999, numSkips: 0, counterexample: null });
      },
    };
    checkProperty('R-a-001', tricky, real.property(real.nat(), () => true), { numRuns: 5 });
    expect(reads).toBe(1);
    expect(got).toEqual([{ kind: 'prop', ruleId: 'R-a-001', numRuns: 5, numSkips: 0 }]);
  });

  it('a sink with fcIdentity true but no fixed realCheck refuses, recording nothing', () => {
    const got: WitnessRecord[] = [];
    const sink = Object.defineProperty((r: WitnessRecord) => got.push(r), 'fcIdentity', { value: true });
    Object.defineProperty(globalThis, SINK, { value: sink, configurable: true });
    const real = esm.default;
    expect(() => checkProperty('R-a-001', real, real.property(real.nat(), () => true))).toThrow(/no realCheck/);
    expect(got).toEqual([]);
  });

  it('reads the process loader once at module load: a later globalThis.process is never asked', () => {
    const realProcess = process;
    let asked = 0;
    const fake = Object.create(realProcess, {
      getBuiltinModule: { get: () => { asked++; return () => { throw new Error('fake loader'); }; } },
      cwd: { get: () => { asked++; return () => '/nowhere'; } },
    });
    Object.defineProperty(globalThis, 'process', { value: fake, configurable: true, writable: true });
    try {
      const real = esm.default;
      expect(() => checkProperty('R-a-001', real, real.property(real.nat(), () => true))).not.toThrow();
      const abs = resolve('/r/a.test.ts');
      expect(callerFromStack(['Error', `    at x (${pathToFileURL(abs).href}:1:2)`].join('\n'), '/self.js')).toBe(abs);
    } finally {
      Object.defineProperty(globalThis, 'process', { value: realProcess, configurable: true, writable: true });
    }
    expect(asked).toBe(0);
  });

  it('fails clearly when fast-check cannot be resolved', () => {
    const got = installSink(true);
    process.chdir(dir);
    try {
      expect(() => checkProperty('R-a-001', stub({ failed: false, numRuns: 1, numSkips: 0 }), {})).toThrow(
        /cannot resolve fast-check/,
      );
    } finally {
      process.chdir(fixture);
    }
    expect(got).toEqual([]);
  });
});

describe('callerFromStack', () => {
  const self = String.raw`C:\tools\lemmata\dist\runtime\witness.js`;
  const stack = (...frames: string[]) => ['Error', `    at callerFile (${self}:20:17)`, ...frames].join('\n');

  it('handles a path with parentheses inside a named frame', () => {
    const f = String.raw`C:\Program Files (x86)\repo\tests\lemmata\R-a-001.test.ts`;
    expect(callerFromStack(stack(`    at Object.<anonymous> (${f}:12:5)`), self)).toBe(f);
  });

  it('handles a path with parentheses in an anonymous frame', () => {
    const f = String.raw`C:\Program Files (x86)\repo\a (copy).test.ts`;
    expect(callerFromStack(stack(`    at ${f}:3:9`), self)).toBe(f);
  });

  it('handles posix paths and file URLs', () => {
    expect(callerFromStack(stack('    at fn (/home/u/(x)/a.test.ts:1:2)'), self)).toBe('/home/u/(x)/a.test.ts');
    const abs = resolve('/home/u (1)/a.test.ts');
    expect(callerFromStack(stack(`    at async fn (${pathToFileURL(abs).href}:1:2)`), self)).toBe(abs);
  });

  it('skips frames in the witness module itself and unparseable frames', () => {
    expect(callerFromStack(stack(`    at witness (${self}:40:3)`, '    at <anonymous>', '    at t (/r/b.test.ts:9:9)'), self)).toBe('/r/b.test.ts');
    expect(callerFromStack(stack('    at <anonymous>'), self)).toBe('');
  });
});

describe('witness and the sink', () => {
  it('no sink: witness is a no-op and writes nothing even with LEMMATA_WITNESS_FILE set', () => {
    writeFileSync(file, '');
    process.env.LEMMATA_WITNESS_FILE = file;
    try {
      expect(() => witness('R-1')).not.toThrow();
      const fc = esm.default;
      expect(() => checkProperty('R-1', fc, fc.property(fc.nat(), () => true))).not.toThrow();
      expect(readFileSync(file, 'utf8')).toBe('');
    } finally {
      delete process.env.LEMMATA_WITNESS_FILE;
    }
  });

  it('witness pushes to the sink', () => {
    const got = installSink(false);
    witness('R-1');
    expect(got).toEqual([{ kind: 'witness', ruleId: 'R-1' }]);
  });

  it('checkProperty with a sink still throws on a failed property', () => {
    installSink(false);
    const fc = { check: () => ({ failed: true, numRuns: 1, numSkips: 0, counterexample: [1] }) };
    expect(() => checkProperty('R-3', fc, {})).toThrow(/Property for R-3 failed/);
  });

  it('checkProperty with a sink refuses a Promise from fc.check and records nothing', async () => {
    const got = installSink(false);
    const pending = Promise.resolve({ failed: false, numRuns: 100, numSkips: 0, counterexample: null });
    const fc = { check: () => pending };
    expect(() => checkProperty('R-4', fc, {})).toThrow(/R-4.*async/);
    expect(got).toEqual([]);
    await pending;
  });

  it('the module has no top-level node: import and never reads LEMMATA_WITNESS_FILE', () => {
    const src = readFileSync(resolve(__dirname, '../../src/runtime/witness.ts'), 'utf8');
    expect(src).not.toMatch(/^import .* from 'node:/m);
    expect(src).not.toContain('LEMMATA_WITNESS_FILE');
  });
});
