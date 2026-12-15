/** User-facing path labels. Diagnostics never need absolute machine paths. */
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/**
 * Describe a harness home symbolically: the default home is `~/.dsh`, any
 * other configured home is `$DSH_HOME`.
 * @param home - resolved harness home.
 * @returns safe label for status/diagnostics text.
 */
export function homeLabel(home) {
  const defaultHome = resolve(homedir(), '.dsh');
  return resolve(home) === defaultHome ? '~/.dsh' : '$DSH_HOME';
}
