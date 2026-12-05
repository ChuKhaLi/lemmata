import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { launcherLine, REEXEC_MARK, reexecWithSigusr1Disabled, sigusr1ReexecArgs } from '../src/reexec.js';

const has = (f: string): boolean => f === '--disable-sigusr1';
const none = (): boolean => false;

describe('sigusr1ReexecArgs', () => {
  it('re-runs the same CLI with --disable-sigusr1 first, the original execArgv and the script argv', () => {
    expect(sigusr1ReexecArgs(['--no-warnings'], ['/usr/bin/node', '/x/cli.js', 'verify', '--root', 'r'], {}, has)).toEqual([
      '--disable-sigusr1',
      '--no-warnings',
      '/x/cli.js',
      'verify',
      '--root',
      'r',
    ]);
  });

  it('does nothing when the Node lacks the flag, it is in execArgv or NODE_OPTIONS (any key case), or this is the re-run', () => {
    const argv = ['node', 'cli.js', 'verify'];
    expect(sigusr1ReexecArgs([], argv, {}, none)).toBeNull();
    expect(sigusr1ReexecArgs(['--disable-sigusr1'], argv, {}, has)).toBeNull();
    expect(sigusr1ReexecArgs([], argv, { NODE_OPTIONS: '--no-warnings --disable-sigusr1' }, has)).toBeNull();
    expect(sigusr1ReexecArgs([], argv, { Node_Options: '--disable-sigusr1' }, has, 'win32')).toBeNull();
    expect(sigusr1ReexecArgs([], argv, { [REEXEC_MARK]: '1' }, has)).toBeNull();
  });

  it('on POSIX only the exact-case NODE_OPTIONS key counts (Node ignores other cases there)', () => {
    const argv = ['node', 'cli.js', 'verify'];
    expect(sigusr1ReexecArgs([], argv, { Node_Options: '--disable-sigusr1' }, has, 'linux')).toEqual(['--disable-sigusr1', 'cli.js', 'verify']);
    expect(sigusr1ReexecArgs([], argv, { NODE_OPTIONS: '--disable-sigusr1' }, has, 'darwin')).toBeNull();
  });
});

describe('reexecWithSigusr1Disabled', () => {
  const fakeProc = (env: NodeJS.ProcessEnv = {}) => {
    const p = Object.assign(new EventEmitter(), {
      execPath: '/n/node',
      execArgv: [] as string[],
      argv: ['/n/node', '/x/cli.js', 'verify'],
      env,
      pid: 42,
      exitCode: undefined as number | undefined,
      allowedNodeEnvironmentFlags: new Set(['--disable-sigusr1']),
      kills: [] as unknown[],
      kill(pid: number, sig?: string) {
        this.kills.push([pid, sig]);
        return true;
      },
    });
    return p;
  };

  it('spawns the re-run with the marker and inherited stdio, and takes its exit code', async () => {
    const proc = fakeProc({ A: '1' });
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    let seen: { cmd: string; args: string[]; opts: { stdio?: unknown; env?: NodeJS.ProcessEnv } } | undefined;
    const p = reexecWithSigusr1Disabled(proc as never, ((cmd: string, args: string[], opts: never) => {
      seen = { cmd, args, opts };
      return child;
    }) as never);
    child.emit('exit', 3, null);
    expect(await p).toBe(true);
    expect(seen!.cmd).toBe('/n/node');
    expect(seen!.args).toEqual(['--disable-sigusr1', '/x/cli.js', 'verify']);
    expect(seen!.opts.stdio).toBe('inherit');
    expect(seen!.opts.env).toEqual({ A: '1', [REEXEC_MARK]: '1' });
    expect(proc.exitCode).toBe(3);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  });

  it('re-raises a signal the child died of, and forwards SIGTERM to the child', async () => {
    const proc = fakeProc();
    const killed: unknown[] = [];
    const child = Object.assign(new EventEmitter(), { kill: (s: unknown) => killed.push(s) });
    const p = reexecWithSigusr1Disabled(proc as never, (() => child) as never);
    proc.emit('SIGTERM');
    expect(killed).toEqual(['SIGTERM']);
    child.emit('exit', null, 'SIGTERM');
    expect(await p).toBe(true);
    expect(proc.kills).toEqual([[42, 'SIGTERM']]);
  });

  it('on POSIX with process.execve: replaces the process (argv and env with the marker), never spawns', async () => {
    const proc = Object.assign(fakeProc({ A: '1' }), { platform: 'linux' as const, calls: [] as unknown[][] });
    const execve = (file: string, args: string[], env: NodeJS.ProcessEnv): void => {
      proc.calls.push([file, args, env]);
    };
    const r = await reexecWithSigusr1Disabled(Object.assign(proc, { execve }) as never, (() => {
      throw new Error('must not spawn');
    }) as never);
    expect(r).toBe(true);
    expect(proc.calls).toEqual([['/n/node', ['/n/node', '--disable-sigusr1', '/x/cli.js', 'verify'], { A: '1', [REEXEC_MARK]: '1' }]]);
    expect(proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('on POSIX without process.execve, and on Windows even with it, keeps the spawn path', async () => {
    for (const extra of [{ platform: 'linux' as const }, { platform: 'win32' as const, execve: () => { throw new Error('must not execve'); } }]) {
      const proc = Object.assign(fakeProc(), extra);
      const child = Object.assign(new EventEmitter(), { kill: () => true });
      let spawned = 0;
      const p = reexecWithSigusr1Disabled(proc as never, (() => {
        spawned++;
        return child;
      }) as never);
      child.emit('exit', 0, null);
      expect(await p).toBe(true);
      expect(spawned).toBe(1);
    }
  });

  it('does not spawn when no re-run is needed', async () => {
    const proc = fakeProc({ [REEXEC_MARK]: '1' });
    expect(await reexecWithSigusr1Disabled(proc as never, (() => {
      throw new Error('must not spawn');
    }) as never)).toBe(false);
  });
});

describe('the CLI re-runs itself with --disable-sigusr1 (real process)', () => {
  it('the working process has the flag in execArgv and exits with the CLI exit code', () => {
    const cli = path.resolve(__dirname, '../dist/cli.js');
    // A usage error exits 2 through the re-run; the parent takes that code.
    const r = spawnSync(process.execPath, [cli, 'no-such-command'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown command 'no-such-command'");
    // The mechanism end to end: a script that calls it and, in the process that does the work, prints its execArgv.
    const dir = mkdtempSync(path.join(tmpdir(), 'sp-reexec-'));
    try {
      const url = pathToFileURL(path.resolve(__dirname, '../dist/reexec.js')).href;
      writeFileSync(path.join(dir, 'probe.mjs'), `import { reexecWithSigusr1Disabled } from ${JSON.stringify(url)};
if (!(await reexecWithSigusr1Disabled())) console.log(JSON.stringify(process.execArgv));
`);
      const probe = spawnSync(process.execPath, [path.join(dir, 'probe.mjs')], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
      expect(probe.status).toBe(0);
      expect(JSON.parse(probe.stdout.trim())).toEqual(['--disable-sigusr1']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('launcherLine', () => {
  const marked = { [REEXEC_MARK]: '1' };
  it('names the Node version when the spawned re-run runs on POSIX without process.execve', () => {
    expect(launcherLine({ env: marked, platform: 'linux', version: 'v22.14.0' })).toBe(
      'inspector signal of the lemmata launcher not disabled (Node v22.14.0 has no process.execve)',
    );
  });
  it('is null on Windows, with execve, or when this is not the re-run', () => {
    expect(launcherLine({ env: marked, platform: 'win32', version: 'v22.14.0' })).toBeNull();
    expect(launcherLine({ env: marked, platform: 'linux', version: 'v22.23.0', execve: () => {} })).toBeNull();
    expect(launcherLine({ env: {}, platform: 'linux', version: 'v22.14.0' })).toBeNull();
  });
});
