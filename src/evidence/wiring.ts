import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'tinyglobby';

export type WiringFile = { path: string; text: string; truncated: boolean };

const MAX_LINES = 400;
const MAX_AUTO = 2;
const AUTO_NAMES = '{container,composition-root,bootstrap}.ts';

const normalizeDir = (d: string): string =>
  path.posix.normalize(d.split(String.fromCharCode(92)).join('/')).replace(/\/+$/, '').replace(/^\.\//, '');

/** Files that hold credentials: never sent to the model, whatever the config says. */
const SECRET_NAME = /^\.env(?:\..+)?$|\.(?:pem|key|p12|pfx|jks|keystore)$|^id_(?:rsa|dsa|ecdsa|ed25519)$|^\.npmrc$|^credentials(?:\.json)?$/i;
const NOT_SECRET = /^\.env\.(?:example|sample|template)$/i;

const isSecretName = (name: string): boolean => SECRET_NAME.test(name) && !NOT_SECRET.test(name);
/** Windows forms that name another file than they seem: a stream (`:`), trailing dot or space, 8.3 short names (`~`). */
const trickySegment = (seg: string): boolean => seg.includes(':') || /[. ]$/.test(seg) || seg.includes('~');

/**
 * The real path to read, or why the file must not be sent to the model. The name is checked as written
 * and as resolved (a symlink named like a guide may point at a secret), the real path must stay inside
 * the repo, and the caller reads exactly the path that was checked. `missing` = it does not exist.
 */
async function resolveSafe(root: string, file: string): Promise<{ real: string } | { refused: string } | 'missing'> {
  if (file.split('/').some(trickySegment)) return { refused: 'the path uses a Windows name form (":", trailing dot or space, "~") that can name another file' };
  if (isSecretName(path.basename(file))) return { refused: 'looks like a secret file; never sent to the model' };
  let realRoot: string;
  let real: string;
  try {
    [realRoot, real] = await Promise.all([realpath(root), realpath(path.join(root, file))]);
  } catch {
    return 'missing';
  }
  const rel = path.relative(realRoot, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { refused: 'its real path is outside the repository (symlink or junction)' };
  if (isSecretName(path.basename(real))) return { refused: 'it resolves to a secret file; never sent to the model' };
  return { real };
}

/**
 * The application's composition root (or maintainer guides), in full up to 400 lines per file, so the
 * writer builds test harnesses the way production wires its services. `configured === null` auto-detects
 * (at most 2); an array, even empty, is used as given. Unsafe files are refused (see resolveSafe).
 */
export async function findWiring(
  root: string,
  configured: string[] | null,
  evidenceDir: string,
  /** receives each configured file that could not be read */
  missing: string[] = [],
  /** receives each file refused for safety (secret-looking name, or real path outside the repo) */
  refused: { path: string; reason: string }[] = [],
): Promise<WiringFile[]> {
  let paths: string[];
  if (configured !== null) {
    paths = configured;
  } else {
    const dir = normalizeDir(evidenceDir);
    const found = await glob([`**/${AUTO_NAMES}`], {
      cwd: root,
      onlyFiles: true,
      followSymbolicLinks: false,
      ignore: [
        '**/node_modules/**',
        '**/dist/**',
        '**/build/**',
        '**/test/**',
        '**/tests/**',
        '**/__tests__/**',
        ...(dir && dir !== '.' ? [`${dir}/**`] : []),
      ],
    });
    paths = found.sort().slice(0, MAX_AUTO);
  }
  const out: WiringFile[] = [];
  for (const p of paths) {
    const safe = await resolveSafe(root, p);
    if (safe === 'missing') {
      missing.push(p);
      continue;
    }
    if ('refused' in safe) {
      refused.push({ path: p, reason: safe.refused });
      continue;
    }
    let text: string;
    try {
      text = await readFile(safe.real, 'utf8');
    } catch {
      missing.push(p);
      continue;
    }
    const lines = text.split(/\r?\n/);
    // A trailing newline ends the last line; it does not start another one.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length > MAX_LINES) {
      out.push({ path: p, text: `${lines.slice(0, MAX_LINES).join('\n')}\n// ... cut after ${MAX_LINES} lines`, truncated: true });
    } else {
      out.push({ path: p, text, truncated: false });
    }
  }
  return out;
}
