import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import {
  asArray,
  asFiniteNumber,
  asObject,
  asString,
} from '../shared/json.js';
import { clamp01, parseIsoTime } from '../shared/quota.js';

/**
 * Parses `omp usage --json` output into a normalized {@link EngineQuota}.
 * Returns `undefined` when no usage reports or buckets are present.
 */
export function parseOmpUsageOutput(
  stdout: string,
  fetchedAt?: string,
): EngineQuota | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }

  const root = parsed as Record<string, unknown>;
  const reports = Array.isArray(root['reports']) ? root['reports'] : [];
  const generatedMs =
    typeof root['generatedAt'] === 'number' && Number.isFinite(root['generatedAt'])
      ? root['generatedAt']
      : undefined;
  const resolvedFetchedAt =
    fetchedAt ??
    (generatedMs !== undefined
      ? new Date(generatedMs).toISOString()
      : new Date().toISOString());

  const groups: EngineQuotaGroup[] = [];

  for (let i = 0; i < reports.length; i += 1) {
    const report = asObject(reports[i]);
    if (!report) continue;

    const provider = asString(report['provider']) ?? `Provider ${i + 1}`;
    const account =
      asString(report['account']) ??
      asString(report['label']) ??
      asString(report['email']) ??
      asString(report['credentialId']);
    const plan = asString(report['plan']) ?? asString(report['tier']);
    const groupName = account ? `${provider} (${account})` : provider;

    const rawWindows =
      asArray(report['windows']) ??
      asArray(report['limits']) ??
      asArray(report['buckets']) ??
      [];
    const buckets: EngineQuotaBucket[] = [];

    rawWindows.forEach((rawWindow, idx) => {
      const win = asObject(rawWindow);
      if (!win) return;
      const remainingFraction = extractRemainingFraction(win);
      if (remainingFraction === undefined) return;

      const id =
        asString(win['id']) ??
        asString(win['window']) ??
        `${provider}-${idx}`;
      const name =
        asString(win['name']) ??
        asString(win['label']) ??
        asString(win['window']) ??
        `Limit ${idx + 1}`;
      const window = asString(win['window']) ?? asString(win['period']);
      const description = asString(win['description']);
      const resetTime = parseIsoTime(
        win['resetAt'] ?? win['reset_time'] ?? win['resetsAt'],
      );

      buckets.push({
        id,
        name,
        ...(description ? { description } : {}),
        ...(window ? { window } : {}),
        remainingFraction,
        ...(resetTime ? { resetTime } : {}),
      });
    });

    if (buckets.length > 0) {
      groups.push({
        name: groupName,
        ...(plan ? { description: plan } : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return undefined;
  }

  return {
    engineId: 'omp',
    groups,
    fetchedAt: resolvedFetchedAt,
  };
}

function extractRemainingFraction(
  win: Record<string, unknown>,
): number | undefined {
  const direct = asFiniteNumber(
    win['remainingFraction'] ?? win['remaining_fraction'],
  );
  if (direct !== undefined) {
    return clamp01(direct);
  }
  const remainingPct = asFiniteNumber(
    win['remainingPercent'] ?? win['remaining_percent'],
  );
  if (remainingPct !== undefined) {
    return clamp01(remainingPct / 100);
  }
  const usedFraction = asFiniteNumber(
    win['usedFraction'] ?? win['used_fraction'] ?? win['utilization'],
  );
  if (usedFraction !== undefined) {
    return clamp01(1 - (usedFraction > 1 ? usedFraction / 100 : usedFraction));
  }
  const usedPct = asFiniteNumber(
    win['usedPercent'] ?? win['used_percent'] ?? win['percentUsed'],
  );
  if (usedPct !== undefined) {
    return clamp01(1 - usedPct / 100);
  }
  const used = asFiniteNumber(win['used']);
  const limit = asFiniteNumber(win['limit'] ?? win['cap']);
  if (used !== undefined && limit !== undefined && limit > 0) {
    return clamp01(1 - used / limit);
  }
  return undefined;
}
