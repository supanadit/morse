import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import { asArray, asFiniteNumber, asObject, asString } from '../shared/json.js';
import { clamp01 } from '../shared/quota.js';

/**
 * Parses the structured JSON emitted by `agy usage --json` into a normalized
 * `EngineQuota` snapshot. Returns `undefined` when the payload has no groups.
 */
export function parseAntigravityQuotaOutput(
  stdout: string,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }

  const data = asObject(asObject(asObject(parsed)?.['command'])?.['data']);
  const rawGroups = asArray(data?.['groups']);
  if (!data || !rawGroups) {
    return undefined;
  }

  const groups: EngineQuotaGroup[] = [];
  for (const item of rawGroups) {
    const rawGroup = asObject(item);
    const groupName = asString(rawGroup?.['name']);
    const rawBuckets = asArray(rawGroup?.['buckets']);
    if (!rawGroup || !groupName || !rawBuckets) {
      continue;
    }

    const buckets: EngineQuotaBucket[] = [];
    for (const bucketItem of rawBuckets) {
      const rawBucket = asObject(bucketItem);
      const id = asString(rawBucket?.['id']);
      const name = asString(rawBucket?.['name']);
      const fraction = asFiniteNumber(rawBucket?.['remaining_fraction']);
      if (!rawBucket || !id || !name || fraction === undefined) {
        continue;
      }

      const description =
        typeof rawBucket['description'] === 'string'
          ? rawBucket['description']
          : undefined;
      const window =
        typeof rawBucket['window'] === 'string'
          ? rawBucket['window']
          : undefined;
      const resetTime = asString(rawBucket['reset_time']);

      buckets.push({
        id,
        name,
        ...(description !== undefined ? { description } : {}),
        ...(window !== undefined ? { window } : {}),
        remainingFraction: clamp01(fraction),
        ...(resetTime ? { resetTime } : {}),
      });
    }

    if (buckets.length > 0) {
      const description =
        typeof rawGroup['description'] === 'string'
          ? rawGroup['description']
          : undefined;
      groups.push({
        name: groupName,
        ...(description !== undefined ? { description } : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return undefined;
  }

  const description =
    typeof data['description'] === 'string' ? data['description'] : undefined;
  return {
    engineId: 'agy',
    ...(description !== undefined ? { description } : {}),
    groups,
    fetchedAt,
  };
}
