import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { addTrialFlags } from '../src/trialFlag.js';

function parse(...args: string[]): boolean | undefined {
  let got: { trial?: boolean } = {};
  const cmd = addTrialFlags(new Command('evidence').exitOverride());
  cmd.action((o: { trial?: boolean }) => {
    got = o;
  });
  cmd.parse(args, { from: 'user' });
  return got.trial;
}

describe('evidence --trial / --no-trial', () => {
  it('--no-trial gives false', () => expect(parse('--no-trial')).toBe(false));
  it('--trial gives true', () => expect(parse('--trial')).toBe(true));
  it('neither gives undefined, so the config decides', () => expect(parse()).toBeUndefined());
});

describe('evidence --trial / --no-trial help', () => {
  it('never claims secrets are stripped, and says the trial is not isolation', () => {
    const help = addTrialFlags(new Command('evidence')).helpInformation().split(/\s+/).join(' ');
    expect(help).not.toMatch(/strip/i);
    expect(help).toContain('only basic system environment variables');
    expect(help).toContain('not isolation');
  });
});
