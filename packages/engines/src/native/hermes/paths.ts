import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';

export function resolveHermesHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['HERMES_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.hermes');
}
