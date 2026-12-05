import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config.js';
import { prepareFailed, runAllPrepares, runPrepare } from '../../src/verify/prepare.js';
import { removeDir } from '../helpers/removeDir.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
}, 60_000);

const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'sp-prepare-'));
  dirs.push(d);
  return d;
};
const node = (code: string): string => `"${process.execPath}" -e "${code}"`;
async function cfg(prepare: string | null): Promise<Config> {
  const c = await loadConfig(tmp());
  return { ...c, verify: { ...c.verify, prepare } };
}

describe('runPrepare', () => {
  it('does nothing when prepare is null', async () => {
    const dir = tmp();
    expect(await runPrepare(dir, await cfg(null))).toBeNull();
  });

  it('runs the command in the directory with the scrubbed environment', async () => {
    const dir = tmp();
    const before = process.env.LEMMATA_SECRET_PROBE;
    process.env.LEMMATA_SECRET_PROBE = 'x';
    try {
      const err = await runPrepare(dir, await cfg(node("require('fs').writeFileSync('m.txt', String(process.env.LEMMATA_SECRET_PROBE))")));
      expect(err).toBeNull();
      expect(existsSync(path.join(dir, 'm.txt'))).toBe(true);
      expect(readFileSync(path.join(dir, 'm.txt'), 'utf8')).toBe('undefined');
    } finally {
      if (before === undefined) delete process.env.LEMMATA_SECRET_PROBE;
      else process.env.LEMMATA_SECRET_PROBE = before;
    }
  });

  it('a non-zero exit returns the bare reason and the output tail', async () => {
    const err = await runPrepare(tmp(), await cfg(node("console.error('build exploded'); process.exit(3)")));
    expect(err).toMatch(/^exit 3: /);
    expect(err).not.toContain('prepare failed');
    expect(err).not.toContain('install');
    expect(err).toContain('build exploded');
  });
});

describe('prepareFailed', () => {
  const NL = String.fromCharCode(10);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  it('names the first line once', () => {
    expect(prepareFailed('exit 1: npm run build' + NL + 'boom')).toBe('prepare failed: exit 1: npm run build');
    expect(prepareFailed('exit 1: x', { suffix: ' after revert' })).toBe('prepare failed after revert: exit 1: x');
  });
  it('with tail appends at most the last 20 output lines', () => {
    const out = prepareFailed(['exit 2: npm run build', ...lines].join(NL), { tail: true });
    const got = out.split(NL);
    expect(got[0]).toBe('prepare failed: exit 2: npm run build');
    expect(got.slice(1)).toEqual(lines.slice(-20));
    expect(prepareFailed('exit 2: x', { tail: true })).toBe('prepare failed: exit 2: x');
  });
});

describe('runAllPrepares', () => {
  const withSuites = async (prepare: string | null, ...suites: [string, string | null][]): Promise<Config> => {
    const c = await cfg(prepare);
    const out: Config['suites'] = {};
    for (const [name, p] of suites) {
      out[name] = { evidenceDir: `shop/${name}/ev`, runner: 'vitest', root: `shop/${name}`, vitestConfig: null, tsconfig: `shop/${name}/tsconfig.json`, prepare: p, description: '' };
    }
    return { ...c, suites: out };
  };

  it('runs verify.prepare then suite prepares in their package dirs', async () => {
    const calls: [string, string | null][] = [];
    const run: typeof runPrepare = async (dir, config, command = config.verify.prepare) => {
      calls.push([dir.split(String.fromCharCode(92)).join('/'), command]);
      return null;
    };
    const c = await withSuites('root-build', ['a', 'build-a'], ['b', null], ['c', 'build-c']);
    expect(await runAllPrepares('/r', c, run)).toBeNull();
    expect(calls).toEqual([['/r', 'root-build'], ['/r/shop/a', 'build-a'], ['/r/shop/c', 'build-c']]);
  });

  it('stops at a failing suite prepare and names the suite', async () => {
    const calls: string[] = [];
    const run: typeof runPrepare = async (dir, _c, command) => {
      calls.push(command ?? '');
      return command === 'build-a' ? 'exit 1: build-a' : null;
    };
    const c = await withSuites(null, ['a', 'build-a'], ['c', 'build-c']);
    expect(await runAllPrepares('/r', c, run)).toBe('suite a: exit 1: build-a');
    expect(calls).toEqual(['build-a']);
  });

  it('no prepares gives null', async () => {
    const run: typeof runPrepare = async () => 'never';
    expect(await runAllPrepares('/r', await withSuites(null, ['a', null]), run)).toBeNull();
  });
});
