import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const ANGULAR_UNIT_TEST_BUILDER = '@angular/build:unit-test';

/**
 * Settings of the build target `ng test` compiles with that can swap, inject or re-resolve source; null when not
 * set. An explicit allow-list: budgets, assets and the rest do not change what the tests run against.
 */
export const BUILD_SETTING_KEYS = [
  'conditions',
  'define',
  'externalDependencies',
  'fileReplacements',
  'loader',
  'polyfills',
  'preserveSymlinks',
  'tsConfig',
] as const;
export type BuildSettings = Record<(typeof BUILD_SETTING_KEYS)[number], unknown>;

export type TestTarget = {
  project: string;
  setupFiles: string[];
  /** The tsconfig `ng test` compiles with: the target's tsConfig, else `<projectRoot>/tsconfig.spec.json` if it exists, else the build target's. */
  tsConfig: string | null;
  builder: string;
  /** The test target's options as `ng test` sees them: `options` with its defaultConfiguration applied. */
  options: Record<string, unknown>;
  /** The resolved build target's settings (see BUILD_SETTING_KEYS), with its configuration(s) applied. */
  build: BuildSettings;
};

const BS = String.fromCharCode(92);

/** Repo-relative POSIX form: `\` -> `/`, no leading `./`. */
function posix(p: string): string {
  let s = p.trim().split(BS).join('/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

type Target = { builder?: string; options?: Record<string, unknown>; configurations?: Record<string, Record<string, unknown>>; defaultConfiguration?: string };
type Project = { root?: string; architect?: Record<string, Target>; targets?: Record<string, Target> };
type AngularJson = { defaultProject?: string; projects?: Record<string, Project> };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const targetsOf = (p: Project | undefined): Record<string, Target> => (p ? (p.architect ?? p.targets ?? {}) : {});

/** A target's options with the named configurations (comma-separated, applied in order) merged over them, as architect does. */
function withConfigurations(t: Target, configuration: string | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(isRecord(t.options) ? t.options : {}) };
  for (const name of (configuration ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const c = isRecord(t.configurations) ? t.configurations[name] : undefined;
    if (isRecord(c)) Object.assign(out, c);
  }
  return out;
}

/** Read the test target of an Angular workspace (`angular.json` at `root`). Throws an Error naming the project/target when it cannot be used. */
export function readTestTarget(root: string, project: string | null, target: string): TestTarget {
  const file = join(root, 'angular.json');
  let ws: AngularJson;
  try {
    ws = JSON.parse(readFileSync(file, 'utf8')) as AngularJson;
  } catch (e) {
    throw new Error(`cannot read angular.json for project ${project ?? '(default)'}, target ${target}: ${(e as Error).message}`);
  }
  const projects = ws.projects ?? {};
  const names = Object.keys(projects);
  let name: string;
  if (project !== null) {
    if (!(project in projects)) {
      throw new Error(`angular.json has no project "${project}" (target ${target}); projects: ${names.join(', ') || '(none)'}`);
    }
    name = project;
  } else if (names.length === 1) {
    name = names[0]!;
  } else if (ws.defaultProject && ws.defaultProject in projects) {
    name = ws.defaultProject;
  } else {
    throw new Error(`angular.json project is ambiguous for target ${target}: set suites.<name>.angular.project to one of ${names.join(', ') || '(none)'}`);
  }
  const t = targetsOf(projects[name])[target];
  if (!t) throw new Error(`angular.json project "${name}" has no target "${target}"`);
  const builder = t.builder ?? '';
  if (builder !== ANGULAR_UNIT_TEST_BUILDER) {
    throw new Error(`angular.json project "${name}" target "${target}" uses builder "${builder}", expected "${ANGULAR_UNIT_TEST_BUILDER}"`);
  }
  // `ng test` without -c applies the test target's defaultConfiguration.
  const options = withConfigurations(t, t.defaultConfiguration);
  const setup = options.setupFiles;
  const setupFiles = (Array.isArray(setup) ? setup : typeof setup === 'string' ? [setup] : []).filter((s): s is string => typeof s === 'string').map(posix);
  const build = resolveBuild(projects, name, options.buildTarget);
  return { project: name, setupFiles, tsConfig: effectiveTsConfig(root, projects[name], options.tsConfig, build.tsConfig), builder, options, build };
}

/** As @angular/build unit-test/options.js: the target's tsConfig, else `<projectRoot>/tsconfig.spec.json` if it exists, else the build target's. */
function effectiveTsConfig(root: string, project: Project | undefined, own: unknown, fromBuild: unknown): string | null {
  if (typeof own === 'string' && own.trim() !== '') return posix(own);
  const projectRoot = typeof project?.root === 'string' ? project.root : '';
  const spec = join(root, projectRoot, 'tsconfig.spec.json');
  if (existsSync(spec)) return posix(relative(root, spec));
  return typeof fromBuild === 'string' && fromBuild.trim() !== '' ? posix(fromBuild) : null;
}

/**
 * The build target the unit-test builder compiles with, as @angular/build does (unit-test/options.js):
 * no buildTarget = `::development`; empty project/target parts = the current project / `build`;
 * no (or an empty) configuration = that target's defaultConfiguration; `a,b` = a then b over the options.
 */
function resolveBuild(projects: Record<string, Project>, current: string, buildTarget: unknown): BuildSettings {
  const spec = typeof buildTarget === 'string' ? buildTarget : '::development';
  const tuple = spec.split(':', 3);
  const project = tuple[0] || current;
  const target = tuple[1] || 'build';
  const t = targetsOf(projects[project])[target];
  const merged = t ? withConfigurations(t, tuple[2] || t.defaultConfiguration) : {};
  return Object.fromEntries(BUILD_SETTING_KEYS.map((k) => [k, merged[k] ?? null])) as BuildSettings;
}

/** Files the test target loads besides setupFiles: runnerConfig (a path), providersFile, and every fileReplacements replace/with. */
export function testTargetFiles(t: TestTarget): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim() !== '') out.push(posix(v));
  };
  add(t.options.runnerConfig);
  add(t.options.providersFile);
  if (Array.isArray(t.build.fileReplacements)) {
    for (const r of t.build.fileReplacements) {
      if (isRecord(r)) {
        add(r.replace);
        add(r.with);
      }
    }
  }
  return [...new Set(out)];
}

/** `polyfills` entries that are files inside the repo (bare package specifiers like `zone.js` are not). */
export function polyfillFiles(root: string, t: TestTarget): string[] {
  const p = t.build.polyfills;
  const entries = (Array.isArray(p) ? p : [p]).filter((e): e is string => typeof e === 'string' && e.trim() !== '');
  const out: string[] = [];
  for (const e of entries) {
    const abs = resolve(root, e);
    const rel = relative(root, abs);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      if (statSync(abs).isFile()) out.push(posix(rel));
    } catch {
      // not a file: a package specifier
    }
  }
  return out;
}

/** Every file `ng test` loads for this target besides the evidence: setup files, the effective tsconfig, target files, polyfill files. */
export function watchedFiles(root: string, t: TestTarget): string[] {
  return [...new Set([...t.setupFiles, ...(t.tsConfig ? [t.tsConfig] : []), ...testTargetFiles(t), ...polyfillFiles(root, t)])];
}

/** `runnerConfig: true`, or a string that is empty after trim (which @angular/build treats as true). */
export const runnerConfigSearches = (t: TestTarget): boolean =>
  t.options.runnerConfig === true || (typeof t.options.runnerConfig === 'string' && t.options.runnerConfig.trim() === '');
