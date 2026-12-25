import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import { resolveClaudeConfigDir } from './history.js';

const execFileAsync = promisify(execFile);

const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_OAUTH_BETA_HEADER = 'oauth-2025-04-20';
const CLAUDE_QUOTA_TIMEOUT_MS = 15_000;

export type ClaudeQuotaFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface FetchClaudeQuotaOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: ClaudeQuotaFetch;
}

interface RawClaudeWindow {
  utilization?: unknown;
  resets_at?: unknown;
  resetsAt?: unknown;
}

const MODEL_LIMIT_LABELS: Record<string, string> = {
  seven_day_opus: 'Opus weekly limit',
  seven_day_sonnet: 'Sonnet weekly limit',
  seven_day_haiku: 'Haiku weekly limit',
  seven_day_oauth_apps: 'OAuth apps weekly limit',
  seven_day_cowork: 'Cowork weekly limit',
};

/**
 * Normalizes Anthropic's `GET /api/oauth/usage` payload into an
 * {@link EngineQuota} snapshot.
 */
export function parseClaudeUsagePayload(
  payload: unknown,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  const root = asObject(payload);
  if (!root) return undefined;

  const groups: EngineQuotaGroup[] = [];

  const usageBuckets: EngineQuotaBucket[] = [];
  addWindowBucket(usageBuckets, 'five-hour', '5-hour limit', '5h', root['five_hour']);
  addWindowBucket(usageBuckets, 'seven-day', 'Weekly limit', 'weekly', root['seven_day']);
  if (usageBuckets.length > 0) {
    groups.push({ name: 'Usage limits', buckets: usageBuckets });
  }

  const modelBuckets: EngineQuotaBucket[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (!key.startsWith('seven_day_') || key === 'seven_day') continue;
    const label =
      MODEL_LIMIT_LABELS[key] ??
      `${formatKeyLabel(key.slice('seven_day_'.length))} weekly limit`;
    addWindowBucket(modelBuckets, key.replace(/_/g, '-'), label, 'weekly', value);
  }
  if (modelBuckets.length > 0) {
    groups.push({ name: 'Model limits', buckets: modelBuckets });
  }

  const extra = asObject(root['extra_usage']);
  if (extra?.['is_enabled'] === true) {
    const utilization = asFiniteNumber(extra['utilization']);
    const usedCredits = asFiniteNumber(extra['used_credits']);
    const monthlyLimit = asFiniteNumber(extra['monthly_limit']);
    let remainingFraction: number | undefined;
    if (utilization !== undefined) {
      remainingFraction = clamp01(1 - utilization / 100);
    } else if (
      usedCredits !== undefined &&
      monthlyLimit !== undefined &&
      monthlyLimit > 0
    ) {
      remainingFraction = clamp01(1 - usedCredits / monthlyLimit);
    }

    if (remainingFraction !== undefined) {
      const description =
        usedCredits !== undefined && monthlyLimit !== undefined
          ? `$${(usedCredits / 100).toFixed(2)} of $${(monthlyLimit / 100).toFixed(2)} used`
          : utilization !== undefined
            ? `${Math.round(utilization)}% used`
            : undefined;
      const resetTime = parseIsoTime(extra['resets_at'] ?? extra['resetsAt']);
      groups.push({
        name: 'Extra usage',
        buckets: [
          {
            id: 'extra-usage',
            name: 'Monthly extra usage',
            ...(description ? { description } : {}),
            window: 'monthly',
            remainingFraction,
            ...(resetTime ? { resetTime } : {}),
          },
        ],
      });
    }
  }

  if (groups.length === 0) {
    return undefined;
  }

  return {
    engineId: 'claude',
    groups,
    fetchedAt,
  };
}

/**
 * Fetches Claude Code subscription quota from Anthropic's OAuth usage endpoint
 * using `CLAUDE_CODE_OAUTH_TOKEN` or `~/.claude/.credentials.json`.
 */
export async function fetchClaudeQuota(
  options: FetchClaudeQuotaOptions = {},
): Promise<EngineQuota | undefined> {
  const env = options.env ?? process.env;
  const token = await resolveClaudeOAuthToken(env);
  if (!token) {
    // Users authenticated exclusively via ANTHROPIC_API_KEY do not have a
    // Claude subscription OAuth usage endpoint.
    if (asString(env['ANTHROPIC_API_KEY'])) {
      return undefined;
    }
    throw new Error('Claude Code is not authenticated');
  }

  const fetchFn: ClaudeQuotaFetch =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  const baseUrl =
    asString(env['CLAUDE_OAUTH_USAGE_URL']) ?? CLAUDE_OAUTH_USAGE_URL;

  const response = await fetchFn(baseUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'anthropic-beta': CLAUDE_OAUTH_BETA_HEADER,
    },
    signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error('Claude Code is not authenticated');
  }
  if (!response.ok) {
    return undefined;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return undefined;
  }

  return parseClaudeUsagePayload(body);
}

async function resolveClaudeOAuthToken(
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const fromEnv = asString(env['CLAUDE_CODE_OAUTH_TOKEN']);
  if (fromEnv) return fromEnv;

  const configDir = resolveClaudeConfigDir(env);
  for (const filename of ['.credentials.json', 'credentials.json']) {
    try {
      const raw = await readFile(join(configDir, filename), 'utf8');
      const token = extractOAuthTokenFromJson(raw);
      if (token) return token;
    } catch {
      // Try next candidate
    }
  }

  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        'security',
        ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
        { timeout: 3_000 },
      );
      const token = extractOAuthTokenFromJson(stdout.trim());
      if (token) return token;
    } catch {
      // Keychain entry unavailable
    }
  }

  return undefined;
}

function extractOAuthTokenFromJson(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const obj = asObject(parsed);
  const oauth = asObject(obj?.['claudeAiOauth']);
  return (
    asString(oauth?.['accessToken']) ??
    asString(oauth?.['access_token']) ??
    asString(obj?.['accessToken'])
  );
}

function addWindowBucket(
  target: EngineQuotaBucket[],
  id: string,
  name: string,
  window: string,
  raw: unknown,
): void {
  const win = asObject(raw) as RawClaudeWindow | undefined;
  if (!win) return;
  const utilization = asFiniteNumber(win.utilization);
  if (utilization === undefined) return;
  const resetTime = parseIsoTime(win.resets_at ?? win.resetsAt);
  target.push({
    id,
    name,
    description: `${Math.round(utilization)}% used`,
    window,
    remainingFraction: clamp01(1 - utilization / 100),
    ...(resetTime ? { resetTime } : {}),
  });
}

function formatKeyLabel(key: string): string {
  return key
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function parseIsoTime(value: unknown): string | undefined {
  const str = asString(value);
  if (!str) return undefined;
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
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
