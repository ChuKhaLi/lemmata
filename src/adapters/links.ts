import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LoggedImport } from '../runtime/importLog.js';
import { guardSettings } from './guardSettings.js';
import { cleanupOnInterrupt } from './interrupt.js';
import { permissionExecArgv, scratchEnv, withNodeOptionsKept } from './permissions.js';
import { AdapterError, type LinkJob, type LinkRun, type RunOpts } from './types.js';
import { clip, repoRelative, resolveEntry, runVitest, snapshotSafeEnv, supportedVitestMajor, vitestMajor, withSigusr1Disabled, wrapperConfig } from './vitest.js';

/**
 * Runs each link on its inputs with the repo's own vitest: same config, aliases, setup files, import guard and
 * permissions as the evidence of the main suite, so what is run here is what the evidence runs.
 */
export async function runLinks(root: string, jobs: LinkJob[], opts: RunOpts = {}): Promise<LinkRun> {
  const entry = resolveEntry(root);
  const tmp = mkdtempSync(path.join(tmpdir(), 'lemmata-'));
  // The test process may write here and nowhere else; the import log is out of its reach.
  const scratch = mkdtempSync(path.join(tmpdir(), 'lemmata-scratch-'));
  const [importLog, notes] = [path.join(tmp, 'imports.jsonl'), path.join(tmp, 'notes.txt')];
  const [jobFile, outFile] = [path.join(scratch, 'jobs.json'), path.join(scratch, 'ends.json')];
  const name = path.basename(tmp);
  const configFile = path.join(root, `.lemmata-vitest-${name}.config.mjs`);
  const testName = `.lemmata-links-${name}.test.mjs`;
  const cleanup = (): void => {
    for (const f of [configFile, path.join(root, testName)]) rmSync(f, { force: true, maxRetries: 5, retryDelay: 200 });
    for (const d of [tmp, scratch]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const release = cleanupOnInterrupt(cleanup);
  try {
    writeFileSync(importLog, '');
    writeFileSync(jobFile, JSON.stringify(Object.fromEntries(jobs.map((j) => [j.ruleId, j.inputs]))));
    writeFileSync(path.join(root, testName), testSource(jobs, jobFile, outFile));
    const guard = await guardSettings(root, { evidenceDir: opts.evidenceDir, buildOutputs: opts.buildOutputs, logFile: null });
    const execArgv = permissionExecArgv({ root, scratch, permissions: opts.permissions });
    const permission = execArgv === null ? null : { execArgv, vitestMajor: supportedVitestMajor(vitestMajor(root)), env: scratchEnv(scratch), notesFile: notes };
    writeFileSync(configFile, wrapperConfig(root, [testName], { userConfig: opts.vitestConfig, guard, permission, importLog }));
    const env = withSigusr1Disabled(withNodeOptionsKept(snapshotSafeEnv({ ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' })));
    const run = await runVitest(root, entry, ['run', `--config=${configFile}`, '--reporter=dot', path.join(root, testName)], env, opts.timeoutMs);
    let ends: LinkRun['ends'];
    try {
      ends = new Map(Object.entries(JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, LinkRun['ends'] extends Map<string, infer V> ? V : never>));
    } catch {
      throw new AdapterError(`the linked code did not run in vitest (exit ${run.code})${run.stderr ? `: ${clip(run.stderr, 500)}` : ''}`);
    }
    const rel = (id: string): string => repoRelative(root, path.resolve(root, id.replace(/^\/@fs\//, '').replace(/[?#].*$/, ''))) ?? id;
    const imports = readFileSync(importLog, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as LoggedImport);
    return { ends, imports: imports.map((i) => ({ from: rel(i.from), spec: i.spec, to: rel(i.to) })) };
  } finally {
    try {
      cleanup();
    } finally {
      release();
    }
  }
}

/** One test, so that the runner has something to run; each link is loaded by itself, so one that fails is alone. */
const testSource = (jobs: LinkJob[], jobFile: string, outFile: string): string => `import { readFileSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
it('runs the links', async () => {
  const jobs = JSON.parse(readFileSync(${JSON.stringify(jobFile)}, 'utf8'));
  const out = {};
  const said = (e) => (e instanceof Error ? e.name + ': ' + e.message : String(e));
  const run = async (id, load) => {
    let link;
    try { ({ link } = await load()); } catch (e) { out[id] = { failed: said(e) }; return; }
    out[id] = { ends: jobs[id].map((x) => { try { return JSON.parse(JSON.stringify(link(x))); } catch (e) { return { error: said(e) }; } }) };
  };
${jobs.map((j) => `  await run(${JSON.stringify(j.ruleId)}, () => import(${JSON.stringify(`./${j.link}`)}));`).join('\n')}
  writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(out));
});
`;
