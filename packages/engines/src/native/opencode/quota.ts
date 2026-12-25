import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
} from '@morse/protocol';
import { resolveXdgDataHome } from '../adapter.js';

const execFileAsync = promisify(execFile);

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
const OPENCODE_QUOTA_TIMEOUT_MS = 15_000;
const OPENCODE_QUOTA_MAX_BUFFER_BYTES = 1024 * 1024;

export type OpenCodeQuotaFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type OpenCodeQuotaExec = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

export interface FetchOpenCodeQuotaOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: OpenCodeQuotaFetch;
  execFileFn?: OpenCodeQuotaExec;
}

interface ResolvedOpenCodeToken {
  token: string;
  explicitGo: boolean;
}

const GO_WINDOWS: ReadonlyArray<{
  key: 'rolling' | 'weekly' | 'monthly';
  name: string;
  window: string;
}> = [
  { key: 'rolling', name: '5-hour limit', window: '5h' },
  { key: 'weekly', name: 'Weekly limit', window: 'weekly' },
  { key: 'monthly', name: 'Monthly limit', window: 'monthly' },
];

/**
 * Normalizes OpenCode Go usage responses into an {@link EngineQuota} snapshot.
 *
 * Accepts both:
 * - Experimental server API (`GET /api/experimental/usage/limits`):
 *   `{ workspace?, go: { rolling, weekly, monthly } }` (optionally wrapped in `data`)
 * - Direct Go usage API (`GET https://opencode.ai/inference/go/v1/usage`):
 *   `{ usage: { rolling, weekly, monthly } }`
 */
export function parseOpenCodeUsagePayload(
  payload: unknown,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  const root = asObject(payload);
  if (!root) return undefined;

  const data = asObject(root['data']);
  const go = asObject(root['go']) ?? asObject(data?.['go']);
  const usage = asObject(root['usage']) ?? asObject(data?.['usage']);
  const meters = go ?? usage;
  if (!meters) return undefined;

  const buckets: EngineQuotaBucket[] = [];
  for (const spec of GO_WINDOWS) {
    const win = asObject(meters[spec.key]);
    if (!win) continue;

    const percent = asFiniteNumber(win['percent']);
    const isLimited =
      win['limited'] === true ||
      asString(win['status'])?.toLowerCase() === 'rate-limited';
    if (percent === undefined && !isLimited) continue;

    const effectivePercent = percent ?? 100;
    const remainingFraction = isLimited
      ? 0
      : clamp01(1 - effectivePercent / 100);
    const description = `${Math.round(effectivePercent)}% used${
      isLimited ? ' · rate-limited' : ''
    }`;
    const resetTime = parseIsoTime(win['resetsAt'] ?? win['resets_at']);

    buckets.push({
      id: spec.key,
      name: spec.name,
      description,
      window: spec.window,
      remainingFraction,
      ...(resetTime ? { resetTime } : {}),
    });
  }

  if (buckets.length === 0) {
    return undefined;
  }

  const workspaceName = asString(
    asObject(root['workspace'] ?? data?.['workspace'])?.['name'],
  );
  const groups: EngineQuotaGroup[] = [
    {
      name: 'OpenCode Go',
      ...(workspaceName ? { description: workspaceName } : {}),
      buckets,
    },
  ];

  return {
    engineId: 'opencode',
    groups,
    fetchedAt,
  };
}

/**
 * Fetches OpenCode Go / Go Plus subscription quota.
 *
 * 1. Tries `opencode api GET /api/experimental/usage/limits` first so OpenCode
 *    v2 SQLite-backed accounts work without reading internal DB tables.
 * 2. Falls back to `GET https://opencode.ai/inference/go/v1/usage` using
 *    `OPENCODE_GO_API_KEY`, `OPENCODE_API_KEY`, or legacy
 *    `$XDG_DATA_HOME/opencode/auth.json`.
 *
 * Returns `undefined` when OpenCode is used without an OpenCode Go subscription.
 */
export async function fetchOpenCodeQuota(
  options: FetchOpenCodeQuotaOptions = {},
): Promise<EngineQuota | undefined> {
  const env = options.env ?? process.env;
  const command = options.command ?? 'opencode';
  const execFn: OpenCodeQuotaExec =
    options.execFileFn ??
    ((file, args, opts) =>
      execFileAsync(file, args, {
        ...opts,
        windowsHide: true,
        ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)
          ? { shell: true }
          : {}),
      }));

  let apiResponded = false;
  try {
    const { stdout } = await execFn(
      command,
      ['api', 'GET', '/api/experimental/usage/limits'],
      {
        env,
        timeout: OPENCODE_QUOTA_TIMEOUT_MS,
        maxBuffer: OPENCODE_QUOTA_MAX_BUFFER_BYTES,
      },
    );
    const trimmed = stdout.trim();
    if (trimmed) {
      const parsed: unknown = JSON.parse(trimmed);
      apiResponded = true;
      const quota = parseOpenCodeUsagePayload(parsed);
      if (quota) {
        return quota;
      }
    }
  } catch {
    // Older OpenCode CLIs or stopped servers may not support this endpoint;
    // fall through to direct HTTP lookup.
  }

  if (apiResponded && !asString(env['OPENCODE_GO_API_KEY'])) {
    return undefined;
  }

  const resolved = await resolveOpenCodeGoToken(env);
  if (!resolved) {
    return undefined;
  }

  const fetchFn: OpenCodeQuotaFetch =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  const baseUrl =
    asString(env['OPENCODE_GO_USAGE_URL']) ?? OPENCODE_GO_USAGE_URL;

  const response = await fetchFn(baseUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${resolved.token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(OPENCODE_QUOTA_TIMEOUT_MS),
  });

  if (response.status === 401 || response.status === 403) {
    if (resolved.explicitGo) {
      throw new Error('OpenCode Go is not authenticated');
    }
    return undefined;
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

  return parseOpenCodeUsagePayload(body);
}

async function resolveOpenCodeGoToken(
  env: NodeJS.ProcessEnv,
): Promise<ResolvedOpenCodeToken | undefined> {
  const goKey = asString(env['OPENCODE_GO_API_KEY']);
  if (goKey) return { token: goKey, explicitGo: true };

  const genericKey = asString(env['OPENCODE_API_KEY']);
  if (genericKey) return { token: genericKey, explicitGo: false };

  const authPath = join(resolveXdgDataHome(env), 'opencode', 'auth.json');
  try {
    const raw = await readFile(authPath, 'utf8');
    const parsed = asObject(JSON.parse(raw));
    if (!parsed) return undefined;

    const goEntry = extractAuthToken(parsed['opencode-go']);
    if (goEntry) return { token: goEntry, explicitGo: true };

    const openCodeEntry = extractAuthToken(parsed['opencode']);
    if (openCodeEntry) return { token: openCodeEntry, explicitGo: false };
  } catch {
    // Legacy auth.json unavailable or unreadable
  }

  return undefined;
}

function extractAuthToken(entry: unknown): string | undefined {
  const direct = asString(entry);
  if (direct) return direct;
  const obj = asObject(entry);
  if (!obj) return undefined;
  return (
    asString(obj['key']) ??
    asString(obj['apiKey']) ??
    asString(obj['access']) ??
    asString(obj['accessToken']) ??
    asString(obj['access_token'])
  );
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
