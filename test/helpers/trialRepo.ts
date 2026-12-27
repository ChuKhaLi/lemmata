import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const LIMIT = 'R-limit-001';
const NL = '\n';

/** A form or API that takes a number of guests; `accepts` is its own code. */
export const harness = (site: string, accepts: string): string =>
  [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    'const [casesFile, out] = process.argv.slice(2);',
    "const cases = JSON.parse(readFileSync(casesFile, 'utf8'));",
    `const accepts = (guests) => ${accepts};`,
    "const results = [...cases.examples, ...(cases.probeInputs ?? [])].map((c) => ({ case: c.id, outcome: accepts(c.input.guests) ? 'accept' : 'reject' }));",
    `writeFileSync(out, JSON.stringify({ protocol: 1, site: '${site}', casesHash: process.env.LEMMATA_CASES_HASH, ranAt: new Date().toISOString(), results }));`,
    '',
  ].join(NL);

export const rulesYaml = (criticality = 'normal'): string =>
  ['spec: spec.md', 'specId: limit', 'rules:', `  - id: ${LIMIT}`, '    statement: A booking takes 1 to 50 guests', '    source: { file: spec.md, line: 1 }', '    kind: limit', `    criticality: ${criticality}`, '    pinned: {}', '    target_level: L2', '    witness: null', ''].join(NL);

export const CASES = {
  protocol: 1,
  rule: LIMIT,
  outcomes: ['accept', 'reject'],
  examples: [
    { id: 'one', input: { guests: 1 }, expect: 'accept' },
    { id: 'none', input: { guests: 0 }, expect: 'reject' },
    { id: 'most', input: { guests: 50 }, expect: 'accept' },
    { id: 'over', input: { guests: 51 }, expect: 'reject' },
  ],
  probes: { seed: 7, count: 20, generators: { guests: { type: 'integer', min: -5, max: 100 } } },
};

export const referenceSource = (max = 50): string =>
  [
    'type Input = { guests: number };',
    "type Outcome = { outcome: 'accept' } | { outcome: 'reject' };",
    'export function reference(input: Input): Outcome {',
    `  if (input.guests < 1 || input.guests > ${max}) return { outcome: 'reject' };`,
    "  return { outcome: 'accept' };",
    '}',
    '',
  ].join(NL);

export const configYaml = (opts: { ios?: boolean; only?: string } = {}): string =>
  [
    'conformance:',
    '  sites:',
    '    api:',
    '      label: API',
    '      run: node harness/api.mjs {cases} {out}',
    '    form:',
    '      label: Web form',
    '      run: node harness/form.mjs {cases} {out}',
    '    ios:',
    '      label: iOS app',
    '      report: ci/ios-*.json',
    '  rules:',
    `    ${LIMIT}: [${opts.only ?? (opts.ios ? 'api, form, ios' : 'api, form')}]`,
    '',
  ].join(NL);

/** A repo with rule, case and reference drafts waiting, and two sites that both keep the rule. */
export function trialRepo(): { root: string; put: (rel: string, text: string) => void; draft: (name: string, text: string) => void } {
  const root = mkdtempSync(join(tmpdir(), 'lemmata-trial-'));
  const put = (rel: string, text: string): void => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const draft = (name: string, text: string): void => put(`.lemmata/drafts/${name}`, text);
  put('package.json', JSON.stringify({ name: 'guests', type: 'module' }));
  put('spec.md', 'A booking takes 1 to 50 guests.\n');
  put('.lemmata/config.yaml', configYaml());
  put('harness/api.mjs', harness('api', 'guests >= 1 && guests <= 50'));
  put('harness/form.mjs', harness('form', 'guests >= 1 && guests <= 50'));
  draft('limit.rules.yaml', rulesYaml());
  draft(`${LIMIT}.cases.json`, JSON.stringify(CASES));
  draft(`${LIMIT}.reference.ts`, referenceSource());
  return { root, put, draft };
}

/** Every file of the repo with its content, to show that nothing was written. */
export function tree(dir: string, prefix = ''): Record<string, string> {
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    if (e.isDirectory()) Object.assign(out, tree(join(dir, e.name), `${prefix}${e.name}/`));
    else out[prefix + e.name] = readFileSync(join(dir, e.name), 'utf8');
  }
  return out;
}
