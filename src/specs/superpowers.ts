import { readFile } from 'node:fs/promises';
import { glob } from 'tinyglobby';
import { SPEC_ID_PATTERN } from '../rules/schema.js';
import type { PlanDoc, SpecAdapter, SpecDoc } from './types.js';

export function specIdFromPath(path: string): string {
  const base = path.split('/').pop()!;
  const id = base
    .replace(/^\d{4}-\d{2}-\d{2}-/, '')
    .replace(/-design\.md$/, '')
    .toLowerCase();
  if (!SPEC_ID_PATTERN.test(id)) {
    throw new Error(`Cannot derive a valid spec id from "${base}" (got "${id}")`);
  }
  return id;
}

export function rulePrefix(specId: string): string {
  return 'R-' + specId.replace(/[^a-z0-9-]/g, '-');
}

export function numbered(lines: string[]): string {
  return lines.map((text, i) => `${i + 1}| ${text}`).join('\n');
}

async function readLines(root: string, path: string): Promise<string[]> {
  const text = await readFile(`${root}/${path}`, 'utf8');
  return text.split('\n').map((l) => l.replace(/\r$/, ''));
}

const SPEC_HEADER = /^\*\*Spec:\*\*\s*`?([^`\s]+)`?/;

export const superpowersAdapter: SpecAdapter = {
  name: 'superpowers',

  async listSpecs(root: string): Promise<SpecDoc[]> {
    const paths = (await glob('docs/superpowers/specs/*-design.md', { cwd: root })).sort();
    return Promise.all(
      paths.map(async (path) => ({
        path,
        specId: specIdFromPath(path),
        lines: await readLines(root, path),
      })),
    );
  },

  async listPlans(root: string): Promise<PlanDoc[]> {
    const paths = (await glob('docs/superpowers/plans/*.md', { cwd: root })).sort();
    return Promise.all(
      paths.map(async (path) => {
        const lines = await readLines(root, path);
        const specPath =
          lines.map((l) => SPEC_HEADER.exec(l)?.[1]).find((m) => m !== undefined) ?? null;
        return { path, specPath, lines };
      }),
    );
  },
};
