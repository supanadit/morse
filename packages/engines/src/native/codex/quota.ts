import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import { asFiniteNumber, asObject, asString } from '../shared/json.js';
import {
  clamp01,
  formatKeyLabel as formatLimitName,
  isoFromEpochSeconds,
} from '../shared/quota.js';

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  promax: 'Pro Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  edu_plus: 'Edu Plus',
  edu_pro: 'Edu Pro',
};

/**
 * Normalizes a Codex `app-server` `account/rateLimits/read` response into
 * an {@link EngineQuota}.
 */
export function parseCodexRateLimitsResponse(
  payload: unknown,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  const root = asObject(payload);
  if (!root) return undefined;

  const byId = asObject(root['rateLimitsByLimitId']);
  const snapshots: Array<{ key?: string; data: Record<string, unknown> }> = [];
  if (byId && Object.keys(byId).length > 0) {
    for (const [key, val] of Object.entries(byId)) {
      const obj = asObject(val);
      if (obj) snapshots.push({ key, data: obj });
    }
  } else {
    const single = asObject(root['rateLimits']);
    if (single) snapshots.push({ data: single });
  }

  const groups: EngineQuotaGroup[] = [];
  let planLabel: string | undefined;

  for (let i = 0; i < snapshots.length; i += 1) {
    const { key, data } = snapshots[i]!;
    const rawPlan = asString(data['planType']);
    if (rawPlan && rawPlan !== 'unknown' && !planLabel) {
      planLabel = formatCodexPlan(rawPlan);
    }

    const groupName =
      asString(data['limitName']) ??
      asString(data['limitId']) ??
      (key ? formatLimitName(key) : 'Codex');
    const buckets: EngineQuotaBucket[] = [];

    const addWindow = (idSuffix: string, fallbackName: string, raw: unknown) => {
      const win = asObject(raw);
      if (!win) return;
      const usedPercent = asFiniteNumber(win['usedPercent']);
      if (usedPercent === undefined) return;
      const mins = asFiniteNumber(win['windowDurationMins']);
      const windowLabel = formatWindowDuration(mins);
      const resetTime = isoFromEpochSeconds(win['resetsAt']);
      buckets.push({
        id: `${key ?? `limit-${i}`}-${idSuffix}`,
        name: windowLabel ? `${windowLabel} limit` : fallbackName,
        description: `${Math.round(usedPercent)}% used`,
        ...(windowLabel ? { window: windowLabel } : {}),
        remainingFraction: clamp01(1 - usedPercent / 100),
        ...(resetTime ? { resetTime } : {}),
      });
    };

    addWindow('primary', 'Primary limit', data['primary']);
    addWindow('secondary', 'Secondary limit', data['secondary']);

    const individual = asObject(data['individualLimit']);
    if (individual) {
      const limitStr = asString(individual['limit']);
      const usedStr = asString(individual['used']);
      const remainingPct = asFiniteNumber(individual['remainingPercent']);
      const unit = asString(individual['unit']) ?? 'credit';
      if (
        limitStr &&
        limitStr.toLowerCase() !== 'unlimited' &&
        remainingPct !== undefined
      ) {
        const resetTime = isoFromEpochSeconds(individual['resetsAt']);
        const unitLabel = unit === 'usd' ? 'USD' : 'credits';
        buckets.push({
          id: `${key ?? `limit-${i}`}-spend`,
          name: 'Spend limit',
          ...(usedStr
            ? { description: `${usedStr} of ${limitStr} ${unitLabel} used` }
            : {}),
          remainingFraction: clamp01(remainingPct / 100),
          ...(resetTime ? { resetTime } : {}),
        });
      }
    }

    const credits = asObject(data['credits']);
    const creditNote =
      credits?.['hasCredits'] === true
        ? credits['unlimited'] === true
          ? 'Unlimited credits'
          : asString(credits['balance'])
            ? `Credits balance: ${asString(credits['balance'])}`
            : undefined
        : undefined;

    if (buckets.length > 0) {
      groups.push({
        name: groupName,
        ...(creditNote ? { description: creditNote } : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return undefined;
  }

  return {
    engineId: 'codex',
    ...(planLabel ? { description: `${planLabel} Plan` } : {}),
    groups,
    fetchedAt,
  };
}

function formatCodexPlan(planType: string): string {
  const lower = planType.toLowerCase();
  return (
    CODEX_PLAN_LABELS[lower] ??
    lower
      .split('_')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

function formatWindowDuration(mins: number | undefined): string | undefined {
  if (mins === undefined || mins <= 0) return undefined;
  if (mins === 10_080) return 'weekly';
  if (mins % 1440 === 0) {
    const days = mins / 1440;
    return days === 7 ? 'weekly' : `${days}d`;
  }
  if (mins % 60 === 0) {
    return `${mins / 60}h`;
  }
  return `${mins}m`;
}
