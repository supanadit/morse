import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Resolves Morse's shared data directory (`$MORSE_HOME` or `~/.morse`).
 * Compatible with Morse v1 (`master`) and shared across server and extension.
 */
export function morseDataDir(
  env: { MORSE_HOME?: string | undefined } = process.env,
): string {
  const explicit = env.MORSE_HOME?.trim();
  return explicit !== undefined && explicit.length > 0
    ? explicit
    : join(homedir(), '.morse');
}

/**
 * Resolves the session index directory (`<morseDataDir>/sessions`).
 */
export function morseSessionsDir(
  env: { MORSE_HOME?: string | undefined } = process.env,
): string {
  return join(morseDataDir(env), 'sessions');
}
