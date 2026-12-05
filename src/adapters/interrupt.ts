/** The slice of `process` the interrupt cleanup uses; injectable so tests can emit a fake signal. */
export type InterruptProc = {
  pid: number;
  on(ev: 'SIGINT' | 'SIGTERM' | 'exit', fn: () => void): unknown;
  listenerCount(ev: 'SIGINT' | 'SIGTERM'): number;
  removeListener(ev: 'SIGINT' | 'SIGTERM' | 'exit', fn: () => void): unknown;
  kill(pid: number, sig: string): unknown;
};

type State = { cleanups: Set<() => void>; detach: () => void };
const states = new WeakMap<InterruptProc, State>();

/**
 * Run `cleanup` (synchronous) if the process exits or gets SIGINT/SIGTERM before the returned dispose
 * is called. One handler set per process serves every registered cleanup, so all of them run (newest
 * first, each in its own try) before the signal is re-raised with the handlers removed, as invert does:
 * the process then ends the conventional way. Used for files that hold unreviewed tests (trial dirs,
 * wrapper vitest configs), which vitest's default include would otherwise pick up later.
 */
export function cleanupOnInterrupt(cleanup: () => void, proc: InterruptProc = process): () => void {
  let st = states.get(proc);
  if (st === undefined) {
    const cleanups = new Set<() => void>();
    const runAll = (): void => {
      const list = [...cleanups].reverse();
      cleanups.clear();
      detach();
      for (const fn of list) {
        try {
          fn();
        } catch {
          // best effort: the next cleanup still runs
        }
      }
    };
    // Re-raise only when no other handler owns the signal: another owner (invert, cleaning its worktrees
    // asynchronously) re-raises when it is done, and re-raising here first would end the process before
    // that (at once on Windows).
    const reraise = (sig: 'SIGINT' | 'SIGTERM'): void => {
      if (proc.listenerCount(sig) === 0) proc.kill(proc.pid, sig);
    };
    const onInt = (): void => {
      runAll();
      reraise('SIGINT');
    };
    const onTerm = (): void => {
      runAll();
      reraise('SIGTERM');
    };
    const onExit = (): void => runAll();
    const detach = (): void => {
      proc.removeListener('SIGINT', onInt);
      proc.removeListener('SIGTERM', onTerm);
      proc.removeListener('exit', onExit);
      if (states.get(proc) === st) states.delete(proc);
    };
    proc.on('SIGINT', onInt);
    proc.on('SIGTERM', onTerm);
    proc.on('exit', onExit);
    st = { cleanups, detach };
    states.set(proc, st);
  }
  st.cleanups.add(cleanup);
  return () => {
    const cur = states.get(proc);
    if (cur === undefined || !cur.cleanups.delete(cleanup)) return;
    if (cur.cleanups.size === 0) cur.detach();
  };
}
