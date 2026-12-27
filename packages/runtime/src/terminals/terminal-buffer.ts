/**
 * Bounded scrollback buffer retained in memory per terminal so reconnecting
 * browser tabs/windows replay recent terminal output cleanly.
 */
export const TERMINAL_BUFFER_CHARS = 256 * 1024;

/**
 * Keeps the trailing `maxChars` of `text`, advancing to the next newline when
 * possible so replayed output does not begin mid-ANSI escape sequence.
 */
export function trimTail(
  text: string,
  maxChars = TERMINAL_BUFFER_CHARS,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const tail = text.slice(-maxChars);
  const newline = tail.indexOf('\n');
  return newline === -1 ? tail : tail.slice(newline + 1);
}
