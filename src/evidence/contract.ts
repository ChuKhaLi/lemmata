import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import ts from 'typescript';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { RULE_ID_PATTERN, SPEC_ID_PATTERN } from '../rules/schema.js';

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Repo-relative posix path: no absolute path, drive letter, backslash, empty/`.`/`..` segment. */
export function isRepoRelativePosixPath(p: string): boolean {
  return (
    p.length > 0 &&
    !p.includes(String.fromCharCode(92)) &&
    !p.startsWith('/') &&
    !/^[A-Za-z]:/.test(p) &&
    !p.split('/').some((s) => s === '..' || s === '.' || s === '' || aliasesOnWindows(s))
  );
}

const WIN32_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * Segments Windows maps onto another name: trailing dot or space (stripped), `:` (alternate data
 * stream or drive), 8.3 short names (`PROGRA~1`), and device names with or without an extension.
 */
function aliasesOnWindows(seg: string): boolean {
  return /[. ]$/.test(seg) || seg.includes(':') || /~\d/.test(seg) || WIN32_DEVICE.test(seg);
}

export const isModulePath = (p: string): boolean => p.endsWith('.ts') && isRepoRelativePosixPath(p);

/** True when repo-relative posix `module` is inside `dir` (case-insensitive, fail closed on any filesystem). */
export function moduleUnderDir(module: string, dir: string): boolean {
  const d = dir.split(String.fromCharCode(92)).join('/').replace(/^(\.\/)+/, '').replace(/\/+$/, '').toLowerCase();
  return d !== '' && module.toLowerCase().startsWith(d + '/');
}

const ModulePath = z
  .string()
  .refine(isModulePath, 'module must be a repo-relative posix .ts path (no absolute path, "..", or backslash)')
  // A stub there would overwrite lemmata's own files (drafts, overlay) during typecheck.
  .refine((p) => !moduleUnderDir(p, '.lemmata'), 'module must not be under .lemmata/');

const DECL_FORM = /^(abstract\s+class|const\s+enum|class|interface|type|function|enum)\s/;
/** `const X: T`, `let X = 1`: a variable declaration, emitted as is (one `;` at the end). */
const VAR_FORM = /^(const|let|var)\s/;
/** A leading `export` / `declare` the stub adds itself (`export const X: T`, `declare function f(): void`). */
const MODIFIERS = /^(?:(?:export|declare)\s+)+/;

/** Build the stub statement for an entry and verify it is exactly one well-formed declaration of `export`. */
export function stubStatement(e: { module: string; export: string; signature: string }): string {
  const sig = e.signature.trim().replace(MODIFIERS, '');
  const text = DECL_FORM.test(sig)
    ? `export declare ${sig}`
    : VAR_FORM.test(sig)
      ? `export declare ${sig.replace(/;+\s*$/, '')};`
      : `export declare const ${e.export}: ${sig};`;
  const where = `${e.module}#${e.export}`;
  const sf = ts.createSourceFile('stub.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  // transpileModule reports the file's syntactic diagnostics through the public API.
  const diags =
    ts.transpileModule(text, {
      fileName: 'stub.ts',
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext },
    }).diagnostics ?? [];
  if (diags.length > 0) {
    throw new Error(`${where}: invalid signature: ${ts.flattenDiagnosticMessageText(diags[0]!.messageText, ' ')}`);
  }
  if (sf.statements.length !== 1) throw new Error(`${where}: signature must be a single declaration`);
  const st = sf.statements[0]!;
  let name: string | undefined;
  if (ts.isVariableStatement(st)) {
    const ds = st.declarationList.declarations;
    if (ds.length === 1 && ts.isIdentifier(ds[0]!.name)) name = ds[0]!.name.text;
  } else if (
    (ts.isClassDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isFunctionDeclaration(st) ||
      ts.isEnumDeclaration(st)) &&
    st.name
  ) {
    name = st.name.text;
  }
  if (name !== e.export) throw new Error(`${where}: signature declares "${name ?? '?'}", expected "${e.export}"`);
  return text;
}

export const ContractEntrySchema = z
  .object({
    module: ModulePath,
    export: z.string().regex(IDENT, 'export must be a valid identifier'),
    signature: z.string().min(1),
    rules: z.array(z.string().regex(RULE_ID_PATTERN, `rule id must match ${RULE_ID_PATTERN.source}`)),
    origin: z.enum(['existing', 'plan', 'proposed']),
  })
  .superRefine((e, ctx) => {
    if (!IDENT.test(e.export) || !isModulePath(e.module)) return;
    try {
      stubStatement(e);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signature'], message: (err as Error).message });
    }
  });
export type ContractEntry = z.infer<typeof ContractEntrySchema>;

/** Shape of a scope entry, `file#name`; `parseScopeEntry` (split at the first `#`) is the authority. */
export const SCOPE_ENTRY_PATTERN = /^.+#.+$/;

/** Split `file#name` at the first `#` (a name may hold one: ES private members, `C.#p`); null when there is no `#`, or file or name is empty. */
export function parseScopeEntry(e: string): { file: string; name: string } | null {
  const i = e.indexOf('#');
  if (i <= 0 || i === e.length - 1) return null;
  return { file: e.slice(0, i), name: e.slice(i + 1) };
}

const ScopeEntry = z.string().refine((e) => {
  if (!SCOPE_ENTRY_PATTERN.test(e)) return false;
  const p = parseScopeEntry(e);
  return p !== null && isRepoRelativePosixPath(p.file) && p.name.length > 0;
}, 'scope entry must be "<repo-relative posix file>#<function name>"');

export const ContractSchema = z
  .object({
    specId: z.string().regex(SPEC_ID_PATTERN, 'specId must match ^[a-z0-9][a-z0-9._-]*$'),
    entries: z.array(ContractEntrySchema),
    scopes: z.record(z.string().regex(RULE_ID_PATTERN, `rule id must match ${RULE_ID_PATTERN.source}`), z.array(ScopeEntry).min(1)).optional(),
  })
  .superRefine((c, ctx) => {
    // Whether a key is a rule of this spec needs the rule sets: verify (lockedScopes) checks that.
    for (const [rule, list] of Object.entries(c.scopes ?? {})) {
      if (new Set(list).size !== list.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scopes', rule], message: `duplicate scope entry for ${rule}` });
      }
    }
    const seen = new Set<string>();
    c.entries.forEach((e, i) => {
      const key = `${e.module}\u0000${e.export}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', i],
          message: `duplicate contract entry ${e.module}#${e.export}`,
        });
      }
      seen.add(key);
    });
  });
export type Contract = z.infer<typeof ContractSchema>;

/** Copy each locked rule's scope into the draft when the draft has none for that rule. */
export function withLockedScopes(draft: Contract, locked: Contract | null): Contract {
  const ls = locked?.scopes;
  if (!ls || Object.keys(ls).length === 0) return draft;
  return { ...draft, scopes: { ...ls, ...draft.scopes } };
}

type Where = 'locked' | 'draft';
const dirFor = (root: string, where: Where) => join(root, '.lemmata', where === 'locked' ? 'contracts' : 'drafts');
export const contractFile = (root: string, specId: string, where: Where) => join(dirFor(root, where), `${specId}.contract.yaml`);

export async function loadContract(root: string, specId: string, where: Where): Promise<Contract | null> {
  if (!SPEC_ID_PATTERN.test(specId)) throw new Error(`Invalid specId "${specId}"`);
  const file = contractFile(root, specId, where);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new Error(`Invalid contract file ${file}: ${(e as Error).message}`);
  }
  const result = ContractSchema.safeParse(raw);
  if (!result.success) {
    const msg = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid contract file ${file}: ${msg}`);
  }
  if (result.data.specId !== specId) {
    throw new Error(`Contract file ${file} has specId "${result.data.specId}" but "${specId}" was requested`);
  }
  return result.data;
}

export async function saveContract(root: string, c: Contract, where: Where): Promise<string> {
  const valid = ContractSchema.parse(c);
  await mkdir(dirFor(root, where), { recursive: true });
  const path = contractFile(root, valid.specId, where);
  await writeFile(path, stringify(valid), 'utf8');
  return path;
}

/** Ambient stubs for contract modules that do not exist yet, keyed by repo-relative path. */
export function contractStubs(root: string, c: Contract): Map<string, string> {
  const lines = new Map<string, string[]>();
  for (const e of c.entries) {
    if (existsSync(join(root, ...e.module.split('/')))) continue;
    const line = stubStatement(e);
    const list = lines.get(e.module) ?? [];
    list.push(line);
    lines.set(e.module, list);
  }
  return new Map([...lines].map(([m, l]) => [m, l.join('\n') + '\n']));
}
