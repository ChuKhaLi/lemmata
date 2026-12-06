import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { AdapterError, type TypeErrorEntry } from './types.js';

export type { TypeErrorEntry };

function resolveTsc(root: string): string {
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const entry = path.join(path.dirname(req.resolve('typescript/package.json')), 'bin', 'tsc');
    if (!existsSync(entry)) throw new Error(`missing ${entry}`);
    return entry;
  } catch (e) {
    throw new AdapterError(
      `typescript not found in ${root} (${(e as Error).message}); install it in the target repo (e.g. pnpm add -D typescript)`,
    );
  }
}

const ERROR_LINE = /^(.+?)\((\d+),\d+\): error TS\d+: (.*)$/;

const clipOut = (s: string, n = 1000): string => (s.trim().length > n ? s.trim().slice(0, n) + '...' : s.trim());

/** Parse tsc output; fail closed on crashes and on errors that are not tied to a file. */
export function parseTscOutput(root: string, out: string, code: number | null): TypeErrorEntry[] {
  const errors: TypeErrorEntry[] = [];
  for (const raw of out.split(/\r?\n/)) {
    const m = ERROR_LINE.exec(raw);
    if (m) {
      const abs = path.resolve(root, m[1]!);
      errors.push({ file: path.relative(root, abs).split(path.sep).join('/'), line: Number(m[2]), message: m[3]! });
    } else if (/error TS\d+/.test(raw)) {
      throw new AdapterError(`tsc reported a non-file error (config or environment problem): ${clipOut(raw)}`);
    }
  }
  if (code !== 0 && errors.length === 0) {
    throw new AdapterError(`tsc failed (exit ${code}) without reporting type errors${out.trim() ? ': ' + clipOut(out) : ''}`);
  }
  return errors;
}

/**
 * The declaration files (`.d.ts`) the base tsconfig includes, root-relative POSIX. The generated config replaces the
 * base include, so ambient declarations it pulled in (worker-configuration.d.ts: `Cloudflare.Env`, `env.d.ts`) are
 * listed explicitly. A base config that does not parse adds nothing: tsc reports it when it extends it.
 */
function ambientDeclarations(root: string, base: string): string[] {
  // TypeScript compares config paths as POSIX strings (a backslash path trips a Debug assertion on Windows).
  const file = base.split(path.sep).join('/');
  let names: string[];
  try {
    const read = ts.readConfigFile(file, (f) => ts.sys.readFile(f));
    if (read.error || !read.config) return [];
    names = ts.parseJsonConfigFileContent(read.config, ts.sys, path.posix.dirname(file), undefined, file).fileNames;
  } catch {
    return [];
  }
  return names
    .filter((f) => /\.d\.[cm]?ts$/i.test(f))
    .map((f) => path.relative(root, path.resolve(f)).split(path.sep).join('/'));
}

/** Typecheck the given files with the target repo's own tsc; returns every error (callers filter). */
export async function typecheck(
  root: string,
  files: string[],
  opts: { overlayRoot?: string; tsconfig?: string | null } = {},
): Promise<TypeErrorEntry[]> {
  if (files.length === 0) return [];
  const tsc = resolveTsc(root);
  const tsconfigName = opts.tsconfig ?? 'tsconfig.json';
  const base = path.join(root, tsconfigName);
  if (!existsSync(base)) throw new AdapterError(`no ${tsconfigName} in ${root}`);
  // Inside the root so TypeScript's default typeRoots (node_modules/@types) match the target repo.
  const cfg = path.join(root, `.lemmata-tsconfig-${randomBytes(6).toString('hex')}.json`);
  try {
    const compilerOptions: Record<string, unknown> = { noEmit: true };
    if (opts.overlayRoot) compilerOptions.rootDirs = [root, opts.overlayRoot];
    // The repo's rootDir (often `src` in a library) is about emit; evidence lives outside it and nothing is emitted.
    // null clears the inherited value rather than forcing one, so sources reached outside the repo (a monorepo
    // sibling) stay allowed as they are without a rootDir.
    compilerOptions.rootDir = null;
    // An inherited outDir without a rootDir makes TypeScript 5.x refuse a package's import of itself through its
    // exports map (TS2209: it maps the output path back to an input and cannot find the root). Nothing is emitted.
    compilerOptions.outDir = null;
    compilerOptions.declarationDir = null;
    writeFileSync(
      cfg,
      JSON.stringify({
        extends: base,
        compilerOptions,
        files: [
          ...new Set([
            ...ambientDeclarations(root, base),
            ...files.map((f) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/')),
          ]),
        ],
        // An empty include would break @types auto-inclusion; a non-matching one just drops the base include.
        include: ['.lemmata-no-such-dir'],
      }),
    );
    const { out, code } = await new Promise<{ out: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, [tsc, '-p', cfg, '--pretty', 'false'], {
        cwd: root,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let buf = '';
      child.stdout.on('data', (d) => (buf += String(d)));
      child.stderr.on('data', (d) => (buf += String(d)));
      child.on('error', (e) => reject(new AdapterError(`failed to start tsc: ${e.message}`)));
      child.on('close', (c) => resolve({ out: buf, code: c }));
    });
    return parseTscOutput(root, out, code);
  } finally {
    rmSync(cfg, { force: true });
  }
}
