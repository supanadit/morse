/** Moves an index within `[0, length)` with wrap-around in either direction. */
export function cycleIndex(
  current: number,
  length: number,
  direction: 1 | -1,
): number {
  if (length <= 0) return 0;
  return (current + direction + length) % length;
}
