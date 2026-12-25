import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  EngineModelOption,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
} from './adapter.js';
import {
  listCodexSessions,
  readCodexSessionHistory,
  resolveCodexSessionJsonlPath,
  resolveCodexSessionsRoot,
} from './codex-history.js';
import { CodexAppServerClient } from '../rpc/codex.js';

export {
  listCodexSessions,
  readCodexSessionHistory,
  resolveCodexSessionJsonlPath,
  resolveCodexSessionsRoot,
};

export interface CodexConfigSummary {
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
}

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
 * Extracts top-level `model`, `model_provider`, and `model_reasoning_effort`
 * settings from a Codex `config.toml` file.
 */
export function parseCodexConfigToml(raw: string): CodexConfigSummary {
  const result: CodexConfigSummary = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    // Stop scanning top-level keys once a TOML [table] header begins.
    if (line.startsWith('[')) {
      break;
    }
    const match = /^([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (!value) continue;
    if (key === 'model') result.model = value;
    else if (key === 'model_provider') result.modelProvider = value;
    else if (key === 'model_reasoning_effort') result.reasoningEffort = value;
  }
  return result;
}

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

export class CodexNative extends EngineNative {
  readonly engineId = 'codex';

  resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
    const custom = env['CODEX_HOME']?.trim();
    return custom || join(resolveHomeDir(env), '.codex');
  }

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const home = this.resolveCodexHome(env);
    return {
      configDirs: [home],
      dataDirs: [join(home, 'sessions')],
    };
  }

  readConfig(env: NodeJS.ProcessEnv = process.env): CodexConfigSummary {
    const configPath = join(this.resolveCodexHome(env), 'config.toml');
    if (!existsSync(configPath)) {
      return {};
    }
    try {
      return parseCodexConfigToml(readFileSync(configPath, 'utf8'));
    } catch {
      return {};
    }
  }

  override resolveModelMetadata(
    modelId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): EngineModelMetadata | undefined {
    if (!modelId) return undefined;
    const config = this.readConfig(env);
    if (config.model && modelId === config.model) {
      return {
        id: config.model,
        provider: config.modelProvider ?? 'openai',
        name: config.model,
      };
    }
    return undefined;
  }

  override listModels(env?: NodeJS.ProcessEnv): EngineModelOption[] {
    const config = this.readConfig(env);
    if (!config.model) {
      return [];
    }
    return [
      {
        id: config.model,
        name: config.model,
        provider: config.modelProvider ?? 'openai',
      },
    ];
  }

  override async listSessions(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[] | undefined> {
    return listCodexSessions(options, env);
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readCodexSessionHistory(sessionId, options);
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    // When called via the ACP bridge (`codex-acp`), query the first-party
    // `codex` binary directly over `codex app-server --stdio`.
    const command = /(?:^|[\\/])codex-acp(?:\.(?:cmd|exe|bat))?$/i.test(
      context.command,
    )
      ? 'codex'
      : context.command;

    const client = new CodexAppServerClient({
      command,
      args: ['app-server', '--stdio'],
      env: context.env,
    });
    try {
      await client.start();
      const response = await client.call('account/rateLimits/read', {});
      return parseCodexRateLimitsResponse(response);
    } finally {
      await client.dispose().catch(() => {});
    }
  }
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

function formatLimitName(limitId: string): string {
  return limitId
    .split(/[-_]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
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

function isoFromEpochSeconds(value: unknown): string | undefined {
  const num = asFiniteNumber(value);
  if (num === undefined) return undefined;
  const ms = num < 1e12 ? num * 1000 : num;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
