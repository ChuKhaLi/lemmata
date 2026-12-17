import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectSite } from '../../src/conformance/collect.js';

let root: string;
let casesFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lemmata-collect-'));
  casesFile = join(root, '.lemmata', 'conformance', 'R-a-001.cases.json');
  await put(casesFile, '{"protocol":1}');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const node = JSON.stringify(process.execPath);
const result = (site: string, ranAt = '2026-12-16T10:00:00Z') =>
  JSON.stringify({ protocol: 1, site, casesHash: 'h1', ranAt, results: [{ case: 'e1', outcome: 'accept' }] });

describe('run sites', () => {
  it('runs the command with the case and out paths and reads its result', async () => {
    await put(
      join(root, 'harness', 'h.js'),
      `const fs = require('fs');
       const [cases, out] = process.argv.slice(2);
       if (cases !== process.env.LEMMATA_CASES || out !== process.env.LEMMATA_OUT) process.exit(9);
       if (!fs.readFileSync(cases, 'utf8').includes('protocol')) process.exit(8);
       fs.writeFileSync(out, ${JSON.stringify(result('web'))});`,
    );
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} h.js {cases} {out}`, cwd: 'harness' }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'web', via: 'ran', result: { site: 'web', casesHash: 'h1' } });
    expect('mtimeMs' in r && r.mtimeMs).toBeGreaterThan(0);
  });

  it('a non-zero exit is an error carrying the stderr line', async () => {
    await put(join(root, 'fail.js'), `console.log('starting'); console.error('cannot load the module'); process.exit(3);`);
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} fail.js {out}` }, casesFile, 20_000);
    expect(r).toEqual({ site: 'web', problem: 'error', detail: 'cannot load the module' });
  });

  it('a harness that outlives the timeout is killed and reported', async () => {
    // The node process is the shell's child: killing only the shell would leave it running.
    const marker = join(root, 'pid.txt');
    await put(join(root, 'slow.js'), `require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 60_000);`);
    const started = Date.now();
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} slow.js ${JSON.stringify(marker)}` }, casesFile, 1000);
    expect(r).toMatchObject({ site: 'web', problem: 'error' });
    expect('detail' in r && r.detail).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pid = Number(await readFile(marker, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive()).toBe(false);
  });

  // cmd.exe expands %VAR% even inside double quotes; POSIX shells expand $VAR and stop at '.
  const oddNames = ['a b', "it's", 'p%PATH%q', 'x&y', ...(process.platform === 'win32' ? [] : ['d$HOME'])];
  it.each(oddNames)('case and out paths survive a root named %s', async (name) => {
    const odd = join(root, name);
    const cases = join(odd, 'c c', 'cases.json');
    await put(cases, '{"protocol":1}');
    await put(
      join(odd, 'h.js'),
      `const fs = require('fs');
       const [c, o] = process.argv.slice(2);
       if (c !== process.env.LEMMATA_CASES || o !== process.env.LEMMATA_OUT) { console.error('mismatch ' + c); process.exit(4); }
       if (!fs.existsSync(c)) { console.error('no cases at ' + c); process.exit(5); }
       fs.writeFileSync(o, ${JSON.stringify(result('web'))});`,
    );
    const r = await collectSite(odd, 'web', { label: 'web', run: `${node} h.js {cases} {out}` }, cases, 20_000);
    expect(r).toMatchObject({ site: 'web', via: 'ran' });
  });

  // Users quote paths by habit; lemmata already quotes the env reference, so a quoted placeholder must not double it.
  const forms = [
    ['bare', '{cases} {out}'],
    ['double-quoted', '"{cases}" "{out}"'],
    ['single-quoted', "'{cases}' '{out}'"],
  ];
  it.each(forms)('a %s placeholder hands the harness the path', async (_form, args) => {
    const odd = join(root, 'a b');
    const cases = join(odd, 'cases.json');
    await put(cases, '{"protocol":1}');
    await put(
      join(odd, 'h.js'),
      `const fs = require('fs');
       const [c, o] = process.argv.slice(2);
       if (c !== process.env.LEMMATA_CASES || o !== process.env.LEMMATA_OUT) { console.error('mismatch ' + c); process.exit(4); }
       fs.writeFileSync(o, ${JSON.stringify(result('web'))});`,
    );
    const r = await collectSite(odd, 'web', { label: 'web', run: `${node} h.js ${args}` }, cases, 20_000);
    expect(r).toMatchObject({ site: 'web', via: 'ran' });
  });

  it('the harness gets the locked case set hash in LEMMATA_CASES_HASH', async () => {
    await put(
      join(root, 'hash.js'),
      `const r = ${result('web')};
       r.casesHash = process.env.LEMMATA_CASES_HASH;
       require('fs').writeFileSync(process.env.LEMMATA_OUT, JSON.stringify(r));`,
    );
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} hash.js` }, casesFile, 20_000, 'abc123');
    expect(r).toMatchObject({ site: 'web', via: 'ran', result: { casesHash: 'abc123' } });
  });

  it('exit 0 without a result file is an error', async () => {
    await put(join(root, 'none.js'), ``);
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} none.js {out}` }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'web', problem: 'error' });
    expect('detail' in r && r.detail).toMatch(/no result file/);
  });

  it('an invalid result file is an error naming the problem', async () => {
    await put(join(root, 'bad.js'), `require('fs').writeFileSync(process.argv[2], '{"protocol":2}');`);
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} bad.js {out}` }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'web', problem: 'error' });
    expect('detail' in r && r.detail).toMatch(/protocol/);
  });

  it('a missing working directory is an error', async () => {
    const r = await collectSite(root, 'web', { label: 'web', run: `${node} -e 0`, cwd: 'nope' }, casesFile, 20_000);
    expect(r).toEqual({ site: 'web', problem: 'error', detail: `cwd not found: ${join(root, 'nope')}` });
  });
});

describe('report sites', () => {
  it('reads the newest file matching the glob', async () => {
    const older = join(root, 'ci', 'a', 'result.json');
    const newer = join(root, 'ci', 'b', 'result.json');
    await put(older, result('ios', '2026-12-01T00:00:00Z'));
    await put(newer, result('ios', '2026-12-10T00:00:00Z'));
    await utimes(older, new Date('2026-12-01'), new Date('2026-12-01'));
    await utimes(newer, new Date('2026-12-10'), new Date('2026-12-10'));
    const r = await collectSite(root, 'ios', { label: 'ios', report: 'ci/**/result.json' }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'ios', via: 'reported', file: newer, result: { ranAt: '2026-12-10T00:00:00Z' } });
    expect('mtimeMs' in r && r.mtimeMs).toBe(new Date('2026-12-10').getTime());
  });

  it('an invalid newest file is an error, never an older file', async () => {
    const older = join(root, 'ci', 'a.json');
    const newer = join(root, 'ci', 'b.json');
    await put(older, result('ios'));
    await put(newer, '{ not json');
    await utimes(older, new Date('2026-12-01'), new Date('2026-12-01'));
    await utimes(newer, new Date('2026-12-10'), new Date('2026-12-10'));
    const r = await collectSite(root, 'ios', { label: 'ios', report: 'ci/*.json' }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'ios', problem: 'error' });
    expect('detail' in r && r.detail).toContain('Invalid result file ci/b.json:');
  });

  it.runIf(process.platform === 'win32')('a Windows pattern with backslashes is read as a path', async () => {
    const file = join(root, 'ci', 'r.json');
    await put(file, result('ios'));
    const r = await collectSite(root, 'ios', { label: 'ios', report: 'ci\\*.json' }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'ios', via: 'reported', file });
  });

  it('no matching file is missing', async () => {
    const r = await collectSite(root, 'ios', { label: 'ios', report: 'ci/*.json' }, casesFile, 20_000);
    expect(r).toMatchObject({ site: 'ios', problem: 'missing' });
  });
});
