import type { Command } from 'commander';

/**
 * `--trial` / `--no-trial` for `evidence`. Neither flag leaves `trial` undefined (use the config). The positive
 * flag is declared first and has no default, so commander does not turn the unset case into `true`.
 */
export function addTrialFlags(cmd: Command): Command {
  return cmd
    .option('--trial', 'run the drafted tests at HEAD (off by default; evidence.trial: true in config turns it on too)')
    .option(
      '--no-trial',
      'do not run the drafted tests at HEAD (the default); with --trial or evidence.trial: true they run with only basic system environment variables (this is not isolation: the tests can read any file your account can read)',
    );
}
