export interface EngineSessionIdentityRef {
  engine: string;
  sessionId: string;
}

/**
 * Morse's deterministic session id, derived from engine kind + engine session id.
 *
 * Uses double 32-bit FNV-1a (64 bits, base36) — identical to Morse v1 (`master`)
 * so existing `~/.morse/sessions` records resolve to the exact same ids with no
 * duplicates or migration required.
 */
export function deriveSessionId(engineRef: EngineSessionIdentityRef): string {
  const key = `${engineRef.engine}\u0000${engineRef.sessionId}`;
  return `${fnv1a(key, 0x811c9dc5).toString(36).padStart(7, '0')}${fnv1a(key, 0x01000193)
    .toString(36)
    .padStart(7, '0')}`;
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
