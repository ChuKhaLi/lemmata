import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { worktreeBase } from '../../src/invert/git.js';

describe('worktreeBase', () => {
  const w = path.win32;
  it('keeps the temp dir when it is on the repo drive', () => {
    expect(worktreeBase('C:\\work\\repo', 'C:\\Temp\\u', w)).toBe('C:\\Temp\\u');
  });
  it('compares drive letters case-insensitively', () => {
    expect(worktreeBase('f:\\work\\repo', 'F:\\Temp', w)).toBe('F:\\Temp');
  });
  it('uses a .lemmata-tmp dir beside the repo when the temp dir is on another drive', () => {
    expect(worktreeBase('F:\\Projects\\app', 'C:\\Temp\\u', w)).toBe('F:\\Projects\\.lemmata-tmp');
  });
  it('treats a UNC share as its own volume', () => {
    expect(worktreeBase('\\\\srv\\share\\repo', 'C:\\Temp', w)).toBe('\\\\srv\\share\\.lemmata-tmp');
  });
  it('falls back to the temp dir when the repo sits at a drive root', () => {
    expect(worktreeBase('F:\\', 'C:\\Temp', w)).toBe('C:\\Temp');
  });
  it('never changes the base on POSIX', () => {
    expect(worktreeBase('/mnt/data/repo', '/tmp', path.posix)).toBe('/tmp');
  });
});
