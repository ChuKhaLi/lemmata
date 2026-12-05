import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, isPermissionArg, keepNodeOptions, keepRepoExecArgv, permissionExecArgv, permissionFlag, permissionLine, permissionsNonDefault, scratchEnv, sigusr1Supported, withNodeOptionsKept } from '../../src/adapters/permissions.js';

const posix = (p: string): string => path.resolve(p).split(path.sep).join('/');

const flagSet = (...f: string[]): { has(x: string): boolean } => new Set(f);
const FS = ['--allow-fs-read', '--allow-fs-write'];
const NODE22 = flagSet('--permission', '--experimental-permission', ...FS, '--allow-child-process', '--allow-addons', '--allow-worker', '--allow-wasi', '--disable-sigusr1');
const NODE25 = flagSet('--permission', ...FS, '--allow-child-process', '--allow-addons', '--allow-worker', '--allow-wasi', '--allow-net', '--disable-sigusr1');
const id = (p: string): string => p;

describe('permission model flag from the flags this Node accepts (no version table)', () => {
  it.each([
    ['--permission and the fs flags', flagSet('--permission', '--experimental-permission', ...FS), '--permission'],
    ['only --experimental-permission', flagSet('--experimental-permission', ...FS), '--experimental-permission'],
    ['no fs flags', flagSet('--permission'), null],
    ['nothing', flagSet(), null],
  ] as const)('%s', (_what, flags, want) => {
    expect(permissionFlag(flags)).toBe(want);
  });

  it('this Node (22.23) has --permission and --disable-sigusr1; sigusr1Supported reads the flag', () => {
    expect(permissionFlag()).toBe('--permission');
    expect(sigusr1Supported()).toBe(true);
    expect(sigusr1Supported(flagSet())).toBe(false);
  });

  it('the summary line names the Node version', () => {
    expect(permissionLine('v21.7.3')).toBe('permission model not available (Node v21.7.3)');
  });
});

describe('permissionExecArgv', () => {
  const root = path.resolve('/repo/app');
  const scratch = path.resolve('/t/lemmata-scratch-abc');

  it('defaults: read anywhere, write only the scratch dir, --disable-sigusr1 when the Node has it', () => {
    expect(permissionExecArgv({ root, scratch, flags: NODE22, realpath: id })).toEqual([
      '--permission',
      '--allow-fs-read=*',
      `--allow-fs-write=${posix(scratch)}/*`,
      '--disable-sigusr1',
    ]);
  });

  it('uses --experimental-permission on a Node that only has that, and null on one without the model', () => {
    expect(permissionExecArgv({ root, scratch, flags: flagSet('--experimental-permission', ...FS), realpath: id })).toEqual([
      '--experimental-permission',
      '--allow-fs-read=*',
      `--allow-fs-write=${posix(scratch)}/*`,
    ]);
    expect(permissionExecArgv({ root, scratch, flags: flagSet('--disable-sigusr1'), realpath: id })).toBeNull();
  });

  it('each knob adds its flag; allowWrite dirs resolve against the root', () => {
    const argv = permissionExecArgv({
      root,
      scratch,
      flags: NODE25,
      realpath: id,
      permissions: { allowWrite: ['out', 'build/cache'], allowChildProcess: true, allowAddons: true, allowWorker: true, allowWasi: true, allowNet: true },
    });
    expect(argv).toEqual([
      '--permission',
      '--allow-fs-read=*',
      `--allow-fs-write=${posix(scratch)}/*`,
      `--allow-fs-write=${posix(path.join(root, 'out'))}/*`,
      `--allow-fs-write=${posix(path.join(root, 'build/cache'))}/*`,
      '--allow-child-process',
      '--allow-addons',
      '--allow-worker',
      '--allow-wasi',
      '--allow-net',
      '--disable-sigusr1',
    ]);
  });

  it('--allow-net only when allowNet is set and the Node knows the flag (25+)', () => {
    const net = { ...DEFAULT_PERMISSIONS, allowNet: true };
    expect(permissionExecArgv({ root, scratch, flags: NODE25, realpath: id })).not.toContain('--allow-net');
    expect(permissionExecArgv({ root, scratch, flags: NODE25, realpath: id, permissions: net })).toContain('--allow-net');
    expect(permissionExecArgv({ root, scratch, flags: NODE22, realpath: id, permissions: net })).not.toContain('--allow-net');
  });

  it('grants each dir as resolved and as its real path, deduplicated; an unresolvable real path is skipped', () => {
    const real = (p: string): string => {
      if (p === scratch) return path.resolve('/private/t/lemmata-scratch-abc');
      if (p.endsWith('gone')) throw new Error('ENOENT');
      return p;
    };
    expect(
      permissionExecArgv({ root, scratch, flags: flagSet('--permission', ...FS), realpath: real, permissions: { ...DEFAULT_PERMISSIONS, allowWrite: ['out', 'gone'] } }),
    ).toEqual([
      '--permission',
      '--allow-fs-read=*',
      `--allow-fs-write=${posix(scratch)}/*`,
      `--allow-fs-write=${posix('/private/t/lemmata-scratch-abc')}/*`,
      `--allow-fs-write=${posix(path.join(root, 'out'))}/*`,
      `--allow-fs-write=${posix(path.join(root, 'gone'))}/*`,
    ]);
  });

  it('uses forward slashes on every platform (Windows drive paths included)', () => {
    for (const a of permissionExecArgv({ root, scratch, flags: NODE22 }) ?? []) expect(a).not.toContain(String.fromCharCode(92));
  });

  it('scratchEnv points TMPDIR, TEMP and TMP at the scratch dir', () => {
    expect(scratchEnv('/s')).toEqual({ TMPDIR: '/s', TEMP: '/s', TMP: '/s' });
  });

  it('permissionsNonDefault is false only for the defaults', () => {
    expect(permissionsNonDefault(DEFAULT_PERMISSIONS)).toBe(false);
    expect(permissionsNonDefault(undefined)).toBe(false);
    expect(permissionsNonDefault({ ...DEFAULT_PERMISSIONS, allowWasi: true })).toBe(true);
    expect(permissionsNonDefault({ ...DEFAULT_PERMISSIONS, allowNet: true })).toBe(true);
    expect(permissionsNonDefault({ ...DEFAULT_PERMISSIONS, allowWrite: ['out'] })).toBe(true);
  });
});

describe("keepRepoExecArgv: a repo's own execArgv keeps only allowlisted flags", () => {
  const allowed = [
    '--max-old-space-size=4096',
    '--max-semi-space-size=64',
    '--stack-size=2000',
    '--no-warnings',
    '--no-deprecation',
    '--trace-warnings',
    '--trace-uncaught',
    '--enable-source-maps',
    '--expose-gc',
    '--conditions=development',
    '--disable-sigusr1',
    '--unhandled-rejections=strict',
  ];

  it('keeps every allowlisted flag, in order, and -C / --conditions with a separate value', () => {
    expect(keepRepoExecArgv([...allowed, '-C', 'browser', '--conditions', 'worker'])).toEqual([...allowed, '-C', 'browser', '--conditions', 'worker']);
    expect(keepRepoExecArgv(['--conditions', '--allow-fs-write=*'])).toEqual([]);
  });

  it.each([
    ['--permission'],
    ['--experimental-permission'],
    ['--allow-fs-write=/x/*'],
    ['--allow-child-process'],
    ['--ALLOW-CHILD-PROCESS'],
    ['--allow_child_process'],
    ['--Allow_Fs_Write=*'],
    ['-allow-addons'],
    ['allow-worker'],
    ['--permission-audit'],
    ['--env-file=.env'],
    ['--env-file-if-exists=.env.test'],
    ['--experimental-config-file=node.config.json'],
    ['--experimental-default-config-file'],
    ['--ENV_FILE=x'],
    ['"--allow-fs-write=*"'],
    ['--require=./x.js'],
    ['--import=./x.mjs'],
    ['--inspect'],
    ['--max-old-space-size=4096 --allow-fs-write=*'],
    ['--conditions=a --allow-child-process'],
    ['--unhandled-rejections=bogus'],
    ['--No-Warnings'],
  ])('drops %s', (flag) => {
    expect(keepRepoExecArgv(['--no-warnings', flag, '--expose-gc'])).toEqual(['--no-warnings', '--expose-gc']);
    expect(isPermissionArg(flag)).toBe(true);
  });

  it('drops a separate value along with its flag, and -C only with a plain value', () => {
    expect(keepRepoExecArgv(['--allow-fs-write', '/anywhere/*', '--no-warnings'])).toEqual(['--no-warnings']);
    expect(keepRepoExecArgv(['--env-file', '.env', '--expose-gc'])).toEqual(['--expose-gc']);
    expect(keepRepoExecArgv(['-C', '--allow-child-process'])).toEqual([]);
    expect(keepRepoExecArgv(['-C'])).toEqual([]);
  });

  it('drops non-strings and takes anything as input', () => {
    expect(keepRepoExecArgv(['--no-warnings', 1, null, '--expose-gc'])).toEqual(['--no-warnings', '--expose-gc']);
    expect(keepRepoExecArgv(undefined)).toEqual([]);
    expect(keepRepoExecArgv('--no-warnings')).toEqual([]);
    for (const a of ['--max-old-space-size=4096', '--no-warnings']) expect(isPermissionArg(a)).toBe(false);
  });
});

describe('NODE_OPTIONS', () => {
  it('keeps only allowlisted flags', () => {
    expect(keepNodeOptions('--max-old-space-size=4096 --allow-fs-write=* --no-warnings')).toBe('--max-old-space-size=4096 --no-warnings');
    expect(keepNodeOptions('--Allow_Child_Process\t--permission --env-file=.env --experimental-default-config-file --conditions=dev')).toBe('--conditions=dev');
    expect(keepNodeOptions('-C browser --require ./x.js')).toBe('-C browser');
    expect(keepNodeOptions(undefined)).toBe('');
  });

  it('drops a value with a double quote or a backslash whole (no re-implementation of Node quoting)', () => {
    expect(keepNodeOptions('--no-warnings "--allow-fs-write=/a b/*"')).toBe('');
    expect(keepNodeOptions('--no-warnings --require "./a\\" --allow-fs-write=*.js"')).toBe('');
    expect(keepNodeOptions('--no-warnings --conditions=a\\b')).toBe('');
  });

  it('withNodeOptionsKept filters NODE_OPTIONS only, and removes it when nothing is left', () => {
    expect(withNodeOptionsKept({ A: '1', NODE_OPTIONS: '--allow-child-process --no-warnings' })).toEqual({ A: '1', NODE_OPTIONS: '--no-warnings' });
    expect(withNodeOptionsKept({ A: '1', NODE_OPTIONS: '--allow-child-process' })).toEqual({ A: '1' });
    expect(withNodeOptionsKept({ A: '1', NODE_OPTIONS: '"--no-warnings"' })).toEqual({ A: '1' });
    const env = { A: '1' };
    expect(withNodeOptionsKept(env)).toBe(env);
  });

  it('withNodeOptionsKept drops every case variant of the key and sets NODE_OPTIONS last', () => {
    expect(withNodeOptionsKept({ A: '1', Node_Options: '--allow-fs-write=* --no-warnings', node_options: '--expose-gc' })).toEqual({
      A: '1',
      NODE_OPTIONS: '--no-warnings --expose-gc',
    });
    expect(withNodeOptionsKept({ node_options: '--allow-fs-write=*' })).toEqual({});
  });
});
