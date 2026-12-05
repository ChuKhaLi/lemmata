/** Basic system variables tools need to start (upper-cased; compared case-insensitively). */
const ALLOWED = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'CI',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
]);
const SENSITIVE = /TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY$/i;

/**
 * The environment for trial test workers: only the basic system variables above (and LC_*), never a
 * secret-looking name even among those. This is not isolation: the tests can still read any file.
 */
export function trialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const up = k.toUpperCase();
    if (!(ALLOWED.has(up) || up.startsWith('LC_')) || SENSITIVE.test(k)) continue;
    out[k] = v;
  }
  return out;
}
