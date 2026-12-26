/**
 * Safe wrappers around `globalThis.localStorage` so storage quota/privacy
 * errors never break application state updates.
 */
export function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function removeStorage(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function readStorageBool(key: string, fallback: boolean): boolean {
  const raw = readStorage(key);
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return fallback;
}

export function writeStorageBool(key: string, value: boolean): void {
  writeStorage(key, value ? '1' : '0');
}

export function readStorageNumber(
  key: string,
  fallback: number,
  min?: number,
  max?: number,
): number {
  const raw = readStorage(key);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  let result = Math.round(parsed);
  if (min !== undefined) result = Math.max(min, result);
  if (max !== undefined) result = Math.min(max, result);
  return result;
}

export function readStorageJson<T>(key: string, fallback: T): T {
  const raw = readStorage(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeStorageJson(key: string, value: unknown): void {
  try {
    writeStorage(key, JSON.stringify(value));
  } catch {
    // Ignore serialization errors.
  }
}
