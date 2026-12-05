import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WitnessRecord } from '../runtime/witness.js';

export type WitnessWhy = 'caller' | 'tampered' | 'outside-test' | 'sink-replaced';

/** A record the setup-file sink accepted, with the caller frame's file (normalized by `norm`). */
export type WitnessRecordWithCaller = WitnessRecord & { caller: string };

/** Meta value the setup file stores under the run key for every test that reached its afterEach. */
export type WitnessMeta = { records: WitnessRecordWithCaller[]; refusals: { why: WitnessWhy; caller: string | null }[] };

/**
 * JS source of `function norm(p, fold, h)`. It runs inside the generated setup file (also in workerd), so it uses
 * only the captured helpers `h` (`slice`, `exec`, `replace`, `lower`, `decode`) and plain operators: strips `file://` (and
 * the extra `/` before a drive letter), turns `\` into `/`, percent-decodes, lower-cases when `fold`.
 */
export const NORM_SOURCE = String.raw`function norm(p, fold, h) {
  var s = p;
  var url = h.slice(s, 0, 7) === 'file://';
  if (url) {
    s = h.slice(s, 7);
    if (h.exec(/^\/[A-Za-z]:/, s) !== null) s = h.slice(s, 1);
  }
  s = h.replace(s, /\\/g, '/');
  if (url) {
    // only a file URL is percent-encoded; a plain path is compared as printed
    try {
      s = h.decode(s);
    } catch (e) {
      // keep the undecoded spelling
    }
  }
  return fold ? h.lower(s) : s;
}`;

/**
 * JS source of `function judge(stack, ctx, h)` (needs `norm` in scope). `ctx = { sink, runtime, test, fold }` holds
 * paths already normalized by `norm`; `h` is `{ split, indexOf, slice, exec, replace, lower, decode }` (uncurried).
 *
 * Frame rule: skip leading frames in `ctx.sink`; the next frame must be in `ctx.runtime` (`witness`/`checkProperty`);
 * skip further runtime frames; the next frame must equal `ctx.test`. `caller` is that next frame (the evidence file
 * on success, the offending module on refusal) or null when no frame parses. Frames are parsed with the anchored
 * form of `FRAME` in `src/runtime/witness.ts`. Observed real stacks (2026-11-22): workerd frames are
 * `    at F:/x/test/a.spec.ts:5:3` / `    at probe (F:/x/p.ts:2:34)`; under ng test user frames look the same
 * and vitest frames are `file:///F:/x/node_modules/vitest/dist/chunks/run.js:1632:35`.
 * Live on a real repo (2026-11-23), both hosts: the runtime frame is the symlink-resolved real path
 * (`at checkProperty (F:/x/lemmata/dist/runtime/witness.js:179:20)`, not the repo's
 * `node_modules/lemmata/…` spelling, no source map), directly followed by the evidence test frame
 * (`at F:/…/test/api/lemmata/demo/x.test.ts:32:5`), with no vitest wrapper frames in between; the sink's own
 * frames are `at handler (F:/…/.lemmata-setup-<key>.mjs:317:9)` / `at dispatch (…:337:14)` at the repo root.
 * workerd prints vitest frames as plain `F:/…` paths, ng test as `file:///F:/…`. A reached module calling
 * `witness()` or the sink directly was refused `caller` naming that module, in both hosts.
 */
export const JUDGE_SOURCE = String.raw`function judge(stack, ctx, h) {
  var FRAME = /^\s*at (?:.*? \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/).*?):\d+:\d+\)?\s*$/;
  var lines = h.split(stack, '\n');
  var has = function (list, f) {
    for (var j = 0; j < list.length; j++) if (list[j] === f) return true;
    return false;
  };
  // Fail closed: every line from the first frame up to and including the caller frame must parse. Line 0 is the
  // header; skipping it assumes a single-line message, which the sink controls (it builds the Error itself).
  var phase = 0; // 0: sink frames, 1: after the first non-sink frame, 2: runtime frame(s) seen
  for (var i = 1; i < lines.length; i++) {
    var m = h.exec(FRAME, lines[i]);
    if (m === null) return { ok: false, why: 'caller', caller: null };
    var f = norm(m[1], ctx.fold, h);
    if (phase === 0 && has(ctx.sink, f)) continue;
    phase = phase === 0 ? 1 : phase;
    if (has(ctx.runtime, f)) {
      phase = 2;
      continue;
    }
    if (phase !== 2) return { ok: false, why: 'caller', caller: f };
    if (ctx.test === null) return { ok: false, why: 'outside-test', caller: f };
    if (f !== ctx.test) return { ok: false, why: 'caller', caller: f };
    return { ok: true, caller: f };
  }
  return { ok: false, why: 'caller', caller: null };
}`;

function real(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * `p` as spelled and with symlinks resolved (the directory's real path when the file does not exist yet, e.g. the
 * setup file before it is written), deduplicated. Stack frames may show either spelling.
 */
export function pathSpellings(p: string): string[] {
  if (!path.isAbsolute(p)) return [p];
  const dir = real(path.dirname(p));
  const resolved = real(p) ?? (dir ? path.join(dir, path.basename(p)) : null);
  return resolved && resolved !== p ? [p, resolved] : [p];
}

/**
 * Absolute paths of `dist/runtime/witness.js` for both trusted copies: the one the repo resolves
 * (`lemmata/witness` from `root`) and the running one next to this module (`.ts` sibling when running from
 * `src`), plus the repo's own `node_modules/lemmata/…` spelling of the first. Each in spelled and real-path form,
 * deduplicated.
 */
export function runtimeFiles(root: string): string[] {
  const spelled: string[] = [];
  try {
    const resolved = createRequire(path.join(root, 'package.json')).resolve('lemmata/witness');
    spelled.push(resolved);
    // createRequire resolves symlinks, so also list the path as the repo spells it (node_modules/lemmata/...): the
    // package dir is the nearest ancestor of the resolved file with a package.json.
    let dir = path.dirname(resolved);
    while (!existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    const viaRepo = path.join(root, 'node_modules', 'lemmata', path.relative(dir, resolved));
    if (existsSync(viaRepo)) spelled.push(viaRepo);
  } catch {
    // not installed in the repo
  }
  const here = fileURLToPath(import.meta.url);
  const ext = path.extname(here) === '.ts' ? '.ts' : '.js';
  spelled.push(path.resolve(path.dirname(here), '..', 'runtime', `witness${ext}`));
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const out = new Map<string, string>();
  for (const p of spelled) {
    for (const v of [p, real(p)]) if (v && !out.has(fold(v))) out.set(fold(v), v);
  }
  return [...out.values()];
}
