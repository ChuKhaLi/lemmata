import path from 'node:path';

/**
 * cpSync filter for copying a shared fixture: skip the temp files lemmata's adapters write into a
 * root (typecheck tsconfig, Stryker configs and sandboxes, overlays) so a concurrent run can never leak
 * one into a copy (and from there into a lock hash).
 */
export const skipTempFiles = (src: string): boolean => {
  const norm = src.split(path.sep).join('/');
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/^\.lemmata-(tsconfig|stryker|vitest)/.test(base)) return false;
  if (/^\.stryker-tmp/.test(base)) return false;
  return !/(^|\/)\.lemmata\/tmp(\/|$)/.test(norm);
};
