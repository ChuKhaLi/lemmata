import { randomBytes } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CostCeilingError, type LlmUsage } from './types.js';

export class CostMeter {
  private spent = 0;
  /** Tags every costs.jsonl line this meter writes, so one run's calls can be summed. */
  readonly runId = `${new Date().toISOString()}-${randomBytes(3).toString('hex')}`;

  constructor(
    private readonly root: string,
    private readonly ceilingUsd: number,
  ) {}

  get spentUsd(): number {
    return this.spent;
  }

  /** Throws once spend has reached the ceiling; the call in flight may overshoot it. */
  guard(label: string): void {
    if (this.spent >= this.ceilingUsd) throw new CostCeilingError(this.spent, this.ceilingUsd, label);
  }

  async record(label: string, usage: LlmUsage, extra: Record<string, unknown> = {}): Promise<void> {
    this.spent += usage.costUsd;
    const dir = join(this.root, '.lemmata');
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), runId: this.runId, label, ...usage, ...extra });
    await appendFile(join(dir, 'costs.jsonl'), line + '\n');
  }
}
