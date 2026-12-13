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

const PI_JSONL_UUID_PATTERN =
  /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Extracts the UUID from a legacy Pi JSONL session path
 * (e.g. `.../2026-10-02T05-35-04-654Z_<uuid>.jsonl`).
 */
export function extractLegacyPiUuid(sessionIdOrFile: string): string | undefined {
  const match = PI_JSONL_UUID_PATTERN.exec(sessionIdOrFile);
  return match?.[1];
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
