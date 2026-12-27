import path from 'node:path';
import ts from 'typescript';

const text = (d: ts.Diagnostic): string => ts.flattenDiagnosticMessageText(d.messageText, ' ');
const lineOf = (d: ts.Diagnostic): string => (d.file && d.start !== undefined ? ` (line ${d.file.getLineAndCharacterOfPosition(d.start).line + 1})` : '');

/** A base was not read: cannot read file (two forms), file not found, circular. 1xxx are syntax errors, here of a base. */
const BASE_LOST = new Set([5012, 5083, 6053, 18000]);

/**
 * A tsconfig with what it extends. One that does not parse throws, saying where, and so does one whose base is missing or does
 * not parse: going on without their options would leave out path aliases, and with them modules the tests reach. `errors`:
 * what else is wrong with its settings (an option this TypeScript does not know, say), for the caller to weigh.
 */
export function readTsconfig(root: string, tsconfig: string): { options: ts.CompilerOptions; errors: ts.Diagnostic[] } {
  // TypeScript compares config paths as POSIX strings: with a backslash path a parse error trips a Debug assertion.
  const file = path.resolve(root, tsconfig).split(path.sep).join('/');
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error) throw new Error(`Cannot read ${tsconfig}${lineOf(read.error)}: ${text(read.error)}`);
  // Relative include/paths/baseUrl resolve against the config's own directory.
  const { options, errors } = ts.parseJsonConfigFileContent(read.config, ts.sys, path.posix.dirname(file), undefined, file);
  const lost = errors.find((e) => BASE_LOST.has(e.code) || (e.code >= 1000 && e.code < 2000));
  if (lost) {
    const at = lost.file ? `${path.relative(root, lost.file.fileName).split(path.sep).join('/')}${lineOf(lost)}: ` : '';
    throw new Error(`Cannot read what ${tsconfig} extends: ${at}${text(lost)}`);
  }
  return { options, errors };
}
