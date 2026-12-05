import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** Set in the re-executed CLI's env so it never re-executes again. */
export const REEXEC_MARK = 'LEMMATA_SIGUSR1_REEXEC';

/**
 * The argv to re-run the CLI with `--disable-sigusr1`, or null when that is not needed: the running Node lacks the flag
 * (`allowedNodeEnvironmentFlags`), it is already in effect (execArgv or NODE_OPTIONS), or this process is the re-run.
 * NODE_OPTIONS: on POSIX only the exact-case key counts (Node ignores other cases there); on Windows, where env names
 * are case-insensitive, any case does.
 * Why: the evidence forks run under Node's permission model, but this process does not; on POSIX a fork could send it
 * SIGUSR1, open its inspector and evaluate code in it, outside every check.
 */
export function sigusr1ReexecArgs(
  execArgv: readonly string[],
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  has: (flag: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (env[REEXEC_MARK] === '1') return null;
  if (!has('--disable-sigusr1')) return null;
  if (execArgv.includes('--disable-sigusr1')) return null;
  const nodeOptions = Object.keys(env)
    .filter((k) => (platform === 'win32' ? k.toUpperCase() === 'NODE_OPTIONS' : k === 'NODE_OPTIONS'))
    .map((k) => env[k] ?? '')
    .join(' ');
  if (nodeOptions.split(/\s+/).includes('--disable-sigusr1')) return null;
  return ['--disable-sigusr1', ...execArgv, ...argv.slice(1)];
}

/**
 * The summary line verify prints when this process is the spawned re-run on POSIX (its launcher, the original process
 * without `--disable-sigusr1`, is still alive as its parent): Node without `process.execve` (before 22.15 / 23.11) could
 * not replace the launcher. Null otherwise (Windows has no SIGUSR1; with execve no launcher remains; no re-run).
 */
export function launcherLine(
  proc: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; version: string; execve?: unknown } = process as never,
): string | null {
  if (proc.platform === 'win32' || proc.env[REEXEC_MARK] !== '1' || typeof proc.execve === 'function') return null;
  return `inspector signal of the lemmata launcher not disabled (Node ${proc.version} has no process.execve)`;
}

type Proc = Pick<NodeJS.Process, 'execPath' | 'execArgv' | 'argv' | 'env' | 'pid' | 'on' | 'removeListener' | 'kill' | 'exitCode' | 'platform'> & {
  allowedNodeEnvironmentFlags: ReadonlySet<string>;
  /** process.execve (Node >= 22.15 / 23.11): replaces the process image, never returns. */
  execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never;
};
type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

/**
 * When needed (sigusr1ReexecArgs), runs the same CLI again with `--disable-sigusr1` and the marker set. On POSIX with
 * `process.execve` the process image is replaced (no launcher stays alive for a fork to signal); this never returns
 * (a fake execve in tests that returns makes this resolve to true). Otherwise (Windows, where SIGUSR1 does not exist;
 * a POSIX Node without execve, which verify then reports, see launcherLine) the CLI is spawned again (stdio inherited)
 * and this resolves to true once it has exited, with this process's exit code set to the child's (or, for a child
 * killed by a signal, that signal re-raised here). SIGINT is left to the child (the terminal sends it to both);
 * SIGTERM / SIGHUP sent to this process are forwarded. Resolves to false, without spawning, when no re-run is needed.
 */
export function reexecWithSigusr1Disabled(proc: Proc = process as unknown as Proc, spawn: Spawn = nodeSpawn): Promise<boolean> {
  const args = sigusr1ReexecArgs(proc.execArgv, proc.argv, proc.env, (f) => proc.allowedNodeEnvironmentFlags.has(f), proc.platform);
  if (args === null) return Promise.resolve(false);
  const env = { ...proc.env, [REEXEC_MARK]: '1' };
  if (proc.platform !== 'win32' && typeof proc.execve === 'function') {
    proc.execve(proc.execPath, [proc.execPath, ...args], env);
    return Promise.resolve(true);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(proc.execPath, args, { stdio: 'inherit', env });
    const ignore = (): void => {};
    const forward = (sig: NodeJS.Signals) => (): void => {
      child.kill(sig);
    };
    const term = forward('SIGTERM');
    const hup = forward('SIGHUP');
    proc.on('SIGINT', ignore);
    proc.on('SIGTERM', term);
    proc.on('SIGHUP', hup);
    const cleanup = (): void => {
      proc.removeListener('SIGINT', ignore);
      proc.removeListener('SIGTERM', term);
      proc.removeListener('SIGHUP', hup);
    };
    child.on('error', (e) => {
      cleanup();
      reject(e);
    });
    child.on('exit', (code, signal) => {
      cleanup();
      if (signal) proc.kill(proc.pid, signal);
      else proc.exitCode = code ?? 1;
      resolve(true);
    });
  });
}
