import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { cleanupOnInterrupt } from '../../src/adapters/interrupt.js';

const fakeProc = () => Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
const count = (p: EventEmitter) => ['SIGINT', 'SIGTERM', 'exit'].map((e) => p.listenerCount(e));

describe('cleanupOnInterrupt', () => {
  it('on SIGINT runs every registered cleanup (newest first), removes its handlers, then re-raises', () => {
    const proc = fakeProc();
    const seen: string[] = [];
    cleanupOnInterrupt(() => seen.push('a'), proc);
    cleanupOnInterrupt(() => {
      seen.push('b');
      throw new Error('one failing cleanup does not stop the others');
    }, proc);
    expect(count(proc)).toEqual([1, 1, 1]);
    proc.emit('SIGINT');
    expect(seen).toEqual(['b', 'a']);
    expect(proc.kill).toHaveBeenCalledWith(4242, 'SIGINT');
    expect(count(proc)).toEqual([0, 0, 0]);
  });

  it('on SIGTERM re-raises SIGTERM; on exit it cleans up without re-raising', () => {
    const term = fakeProc();
    const t = vi.fn();
    cleanupOnInterrupt(t, term);
    term.emit('SIGTERM');
    expect(t).toHaveBeenCalledOnce();
    expect(term.kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    const ex = fakeProc();
    const e = vi.fn();
    cleanupOnInterrupt(e, ex);
    ex.emit('exit', 0);
    expect(e).toHaveBeenCalledOnce();
    expect(ex.kill).not.toHaveBeenCalled();
    expect(count(ex)).toEqual([0, 0, 0]);
  });

  it('leaves the re-raise to another owner of the signal (invert cleaning its worktrees asynchronously)', async () => {
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      const proc = fakeProc();
      let finished = false;
      // Registered first, as invert does before it runs verify: an async cleanup that re-raises when done.
      const owner = (): void => {
        void Promise.resolve().then(() => {
          finished = true;
          proc.removeListener(sig, owner);
          proc.kill(proc.pid, sig);
        });
      };
      proc.on(sig, owner);
      const mine = vi.fn();
      cleanupOnInterrupt(mine, proc);
      proc.emit(sig);
      expect(mine).toHaveBeenCalledOnce();
      // Re-raising now would end the process (at once on Windows) before the owner's cleanup is done.
      expect(proc.kill).not.toHaveBeenCalled();
      await Promise.resolve();
      await Promise.resolve();
      expect(finished).toBe(true);
      expect(proc.kill).toHaveBeenCalledTimes(1);
      expect(proc.kill).toHaveBeenCalledWith(4242, sig);
      expect(count(proc)).toEqual([0, 0, 0]);
    }
  });

  it('dispose removes one cleanup; the handlers go when the last one is disposed', () => {
    const proc = fakeProc();
    const a = vi.fn();
    const b = vi.fn();
    const da = cleanupOnInterrupt(a, proc);
    const db = cleanupOnInterrupt(b, proc);
    da();
    expect(count(proc)).toEqual([1, 1, 1]);
    db();
    db();
    expect(count(proc)).toEqual([0, 0, 0]);
    proc.emit('SIGINT');
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });
});
