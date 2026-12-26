import { asFiniteNumber, asString } from './json.js';

export function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

export function formatKeyLabel(key: string): string {
  return key
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function isoFromEpochSeconds(value: unknown): string | undefined {
  const num = asFiniteNumber(value);
  if (num === undefined) return undefined;
  const ms = num < 1e12 ? num * 1000 : num;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function parseIsoTime(value: unknown): string | undefined {
  const fromEpoch = isoFromEpochSeconds(value);
  if (fromEpoch !== undefined) {
    return fromEpoch;
  }
  const str = asString(value);
  if (!str) return undefined;
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}
