import path from 'node:path';
import ts from 'typescript';

const text = (d: ts.Diagnostic): string => ts.flattenDiagnosticMessageText(d.messageText, ' ');

/**
 * A tsconfig with what it extends. One that does not parse throws, saying where: going on without its options would leave out
 * its path aliases, and with them modules the tests reach. `errors`: what is wrong with its settings (an option that
 * does not exist, a missing base), for the caller to weigh.
 */
export function readTsconfig(root: string, tsconfig: string): { options: ts.CompilerOptions; errors: ts.Diagnostic[] } {
  // TypeScript compares config paths as POSIX strings: with a backslash path a parse error trips a Debug assertion.
  const file = path.resolve(root, tsconfig).split(path.sep).join('/');
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error) {
    const { file: source, start } = read.error;
    const line = source !== undefined && start !== undefined ? ` (line ${source.getLineAndCharacterOfPosition(start).line + 1})` : '';
    throw new Error(`Cannot read ${tsconfig}${line}: ${text(read.error)}`);
  }
  // Relative include/paths/baseUrl resolve against the config's own directory.
  const { options, errors } = ts.parseJsonConfigFileContent(read.config, ts.sys, path.posix.dirname(file), undefined, file);
  return { options, errors };
}
