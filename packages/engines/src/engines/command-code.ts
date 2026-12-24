import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  EngineCLI,
  type EngineCapabilities,
  type EngineEvent,
  type EngineInteractionHandler,
  type EngineSession,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
  EngineTuiAction,
} from '@morse/protocol';
import { AcpEngine, type AcpEngineOptions } from '../acp/acp-engine.js';

const COMMAND_CODE_CAPABILITIES: EngineCapabilities = {
  streaming: true,
  modes: true,
  models: true,
  resume: true,
  messageEdit: false,
  messageFork: false,
  multiPhase: true,
  quota: true,
  tui: true,
  promptMedia: { image: true, audio: false, video: false },
};

const COMMAND_CODE_PRODUCTION_API_URL = 'https://api.commandcode.ai';
const COMMAND_CODE_STAGING_API_URL = 'https://staging-api.commandcode.ai';
const COMMAND_CODE_LOCAL_API_URL = 'http://localhost:9090';
const COMMAND_CODE_QUOTA_TIMEOUT_MS = 15_000;

const COMMAND_CODE_PLAN_NAMES: Record<string, string> = {
  'individual-go': 'Go',
  'individual-go-v1': 'Go',
  'individual-goat': 'GOAT',
  'individual-pro': 'Pro',
  'individual-pro-v1': 'Pro',
  'individual-provider': 'Provider',
  'individual-max': 'Max',
  'individual-ultra': 'Ultra',
  'teams-pro': 'Teams Pro',
};

const COMMAND_CODE_PLAN_CREDITS: Record<string, number> = {
  'individual-go': 10,
  'individual-go-v1': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
};

const COMMAND_CODE_PLAN_KEYS = Object.keys(COMMAND_CODE_PLAN_CREDITS).sort(
  (a, b) => b.length - a.length,
);

export interface CommandCodeQuotaPayload {
  whoami?: unknown;
  credits?: unknown;
  subscription?: unknown;
  summary?: unknown;
}

export type CommandCodeQuotaFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface FetchCommandCodeQuotaOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: CommandCodeQuotaFetch;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function nonNegative(value: unknown): number {
  return Math.max(0, finiteNumber(value) ?? 0);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function isoFromTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const raw = stringValue(value);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

function resolveCommandCodePlan(
  planId: unknown,
): { name: string; monthlyCredits: number } | undefined {
  const raw = stringValue(planId);
  if (!raw) return undefined;
  const normalized = raw.toLowerCase().replace(/_/g, '-');
  const key = COMMAND_CODE_PLAN_KEYS.find((candidate) =>
    normalized.startsWith(candidate),
  );
  if (!key) return undefined;
  return {
    name: COMMAND_CODE_PLAN_NAMES[key] ?? key,
    monthlyCredits: COMMAND_CODE_PLAN_CREDITS[key],
  };
}

export function parseCommandCodeQuotaPayload(
  payload: CommandCodeQuotaPayload,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  const whoami = asObject(payload.whoami);
  const creditsResponse = asObject(payload.credits);
  const creditsInfo = asObject(creditsResponse?.['credits']);
  const windowLimits = asObject(creditsResponse?.['windowLimits']);
  const subscription = asObject(asObject(payload.subscription)?.['data']);
  const summary = asObject(payload.summary);

  const plan = resolveCommandCodePlan(subscription?.['planId']);
  const subscriptionStatus = stringValue(subscription?.['status']);

  const monthlyCredits = nonNegative(creditsInfo?.['monthlyCredits']);
  const purchasedCredits = nonNegative(creditsInfo?.['purchasedCredits']);
  const freeCredits = nonNegative(creditsInfo?.['freeCredits']);
  const extraCredits = purchasedCredits + freeCredits;
  const totalRemaining = monthlyCredits + extraCredits;
  const totalSpent = nonNegative(summary?.['totalCost']);
  const activePlanCredits =
    subscriptionStatus === 'active' && plan ? plan.monthlyCredits : undefined;
  const totalPool =
    activePlanCredits !== undefined
      ? Math.max(activePlanCredits, monthlyCredits) + extraCredits
      : totalSpent + totalRemaining;
  const hasCredits =
    creditsInfo !== undefined || totalRemaining > 0 || totalSpent > 0;

  const groups: EngineQuotaGroup[] = [];

  if (hasCredits) {
    const groupDescriptionParts: string[] = [];
    if (subscriptionStatus) groupDescriptionParts.push(subscriptionStatus);
    const requestCount = finiteNumber(summary?.['totalCount']);
    if (requestCount !== undefined) {
      const periodBasis = stringValue(summary?.['periodBasis']);
      groupDescriptionParts.push(
        `${Math.round(requestCount).toLocaleString('en-US')} ${
          periodBasis === 'billing-period'
            ? 'requests this month'
            : 'requests this period'
        }`,
      );
    }
    const resetTime = isoFromTimestamp(subscription?.['currentPeriodEnd']);
    groups.push({
      name: plan ? `${plan.name} Plan` : 'Plan credits',
      ...(groupDescriptionParts.length > 0
        ? { description: groupDescriptionParts.join(' · ') }
        : {}),
      buckets: [
        {
          id: 'credits',
          name: `Credits · ${formatUsd(totalRemaining)} of ${formatUsd(totalPool)}`,
          ...(extraCredits > 0
            ? { description: `${formatUsd(extraCredits)} extra credits` }
            : {}),
          remainingFraction:
            totalPool > 0 ? clampFraction(totalRemaining / totalPool) : 0,
          ...(resetTime ? { resetTime } : {}),
        },
      ],
    });
  }

  if (windowLimits?.['limited']) {
    const buckets: EngineQuotaBucket[] = [];
    const addWindow = (
      id: string,
      name: string,
      window: string,
      raw: unknown,
    ): void => {
      const limit = asObject(raw);
      if (!limit) return;
      const used = finiteNumber(limit['used']);
      const cap = finiteNumber(limit['cap']);
      if (used === undefined || cap === undefined) return;
      const remainingFraction =
        cap > 0 ? clampFraction(1 - used / cap) : 1;
      const resetTime = isoFromTimestamp(limit['resetAt']);
      buckets.push({
        id,
        name,
        description: `${formatUsd(Math.max(0, used))} of ${formatUsd(Math.max(0, cap))} used`,
        window,
        remainingFraction,
        ...(resetTime ? { resetTime } : {}),
      });
    };
    addWindow('five-hour', '5-hour limit', '5h', windowLimits['fiveHour']);
    addWindow('weekly', 'Weekly limit', 'weekly', windowLimits['weekly']);
    if (buckets.length > 0) {
      groups.push({ name: 'Usage limits', buckets });
    }
  }

  const orgLimits = Array.isArray(whoami?.['orgLimits'])
    ? whoami['orgLimits']
    : [];
  const orgBuckets: EngineQuotaBucket[] = [];
  orgLimits.forEach((raw, index) => {
    const limit = asObject(raw);
    if (!limit) return;
    const spent = finiteNumber(limit['spent']);
    const cap = finiteNumber(limit['limit']);
    if (spent === undefined || cap === undefined) return;
    const exceeded = limit['exceeded'] === true;
    const remainingFraction =
      exceeded || cap <= 0 ? 0 : clampFraction(1 - spent / cap);
    const label =
      limit['scope'] === 'model'
        ? (stringValue(limit['modelLabel']) ??
          stringValue(limit['model']) ??
          'Model')
        : 'Org-wide';
    const resetTime = isoFromTimestamp(limit['resetAt']);
    orgBuckets.push({
      id: `org-limit-${index}`,
      name: label,
      description: `${formatUsd(Math.max(0, spent))} of ${formatUsd(Math.max(0, cap))} used${exceeded ? ' · limit reached' : ''}`,
      remainingFraction,
      ...(resetTime ? { resetTime } : {}),
    });
  });
  if (orgBuckets.length > 0) {
    groups.push({ name: 'Spend limits', buckets: orgBuckets });
  }

  if (groups.length === 0) {
    return undefined;
  }

  return {
    engineId: 'command-code',
    ...(plan
      ? {
          description: `${plan.name} Plan${subscriptionStatus ? ` · ${subscriptionStatus}` : ''}`,
        }
      : {}),
    groups,
    fetchedAt,
  };
}

function resolveCommandCodeApiBaseUrl(env: NodeJS.ProcessEnv): string {
  const custom = stringValue(env['COMMANDCODE_API_URL']);
  if (custom) return custom.replace(/\/+$/, '');
  const apiEnv = env['COMMANDCODE_API_ENV'];
  if (apiEnv === 'local') return COMMAND_CODE_LOCAL_API_URL;
  if (apiEnv === 'staging') return COMMAND_CODE_STAGING_API_URL;
  return COMMAND_CODE_PRODUCTION_API_URL;
}

async function resolveCommandCodeApiKey(
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const fromEnv = stringValue(env['COMMAND_CODE_API_KEY']);
  if (fromEnv) return fromEnv;

  const apiEnv = env['COMMANDCODE_API_ENV'];
  const authFileName =
    apiEnv === 'local'
      ? 'auth.local.json'
      : apiEnv === 'staging'
        ? 'auth.staging.json'
        : 'auth.json';
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  try {
    const raw = await readFile(
      join(home, '.commandcode', authFileName),
      'utf-8',
    );
    const parsed = asObject(JSON.parse(raw));
    return stringValue(parsed?.['apiKey']);
  } catch {
    return undefined;
  }
}

async function fetchCommandCodeJson(
  fetchFn: CommandCodeQuotaFetch,
  url: string,
  apiKey: string,
): Promise<unknown> {
  const response = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(COMMAND_CODE_QUOTA_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error('Command Code is not authenticated');
  }
  if (!response.ok) {
    return undefined;
  }
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

export async function fetchCommandCodeQuota(
  options: FetchCommandCodeQuotaOptions = {},
): Promise<EngineQuota | undefined> {
  const env = options.env ?? process.env;
  const apiKey = await resolveCommandCodeApiKey(env);
  if (!apiKey) {
    throw new Error('Command Code is not authenticated');
  }

  const fetchFn: CommandCodeQuotaFetch =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  const baseUrl = resolveCommandCodeApiBaseUrl(env);
  const read = (path: string) =>
    fetchCommandCodeJson(fetchFn, `${baseUrl}${path}`, apiKey);

  const whoami = await read('/v1/whoami?limits=1');
  const org = asObject(asObject(whoami)?.['org']);
  const orgId = stringValue(org?.['id']);
  const orgQuery = orgId ? `orgId=${encodeURIComponent(orgId)}` : '';
  const withOrg = (path: string) =>
    orgQuery ? `${path}?${orgQuery}` : path;

  const [credits, subscription] = await Promise.all([
    read(withOrg('/v1/billing/credits')),
    read(withOrg('/v1/billing/subscriptions')),
  ]);

  const periodStart = stringValue(
    asObject(asObject(subscription)?.['data'])?.['currentPeriodStart'],
  );
  const summaryParams = new URLSearchParams();
  if (orgId) summaryParams.set('orgId', orgId);
  if (periodStart) summaryParams.set('since', periodStart);
  const summaryQuery = summaryParams.toString();
  const summary = await read(
    `/v1/usage/summary${summaryQuery ? `?${summaryQuery}` : ''}`,
  );

  return parseCommandCodeQuotaPayload({
    whoami,
    credits,
    subscription,
    summary,
  });
}

class CommandCodeWorker extends AcpEngine {
  readonly id = 'command-code';
  readonly name = 'Command Code';
  readonly transport = 'acp';
  readonly command = 'command-code';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_COMMAND_CODE'];
  protected override readonly authMethodId = 'command-code-cli';
  override readonly capabilities: EngineCapabilities = COMMAND_CODE_CAPABILITIES;
}

export class EngineCommandCode extends EngineCLI {
  readonly id = 'command-code';
  readonly name = 'Command Code';
  readonly transport = 'acp';
  readonly command = 'command-code';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_COMMAND_CODE'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = COMMAND_CODE_CAPABILITIES;

  private readonly workers = new Map<string, CommandCodeWorker>();
  private readonly starting = new Map<string, Promise<CommandCodeWorker>>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private interactionHandler?: EngineInteractionHandler;

  constructor(private readonly options: AcpEngineOptions = {}) {
    super();
  }

  override async getQuota(): Promise<EngineQuota | undefined> {
    return fetchCommandCodeQuota({ env: this.options.env ?? process.env });
  }

  override setInteractionHandler(
    handler: EngineInteractionHandler | undefined,
  ): void {
    this.interactionHandler = handler;
    for (const worker of this.workers.values()) {
      worker.setInteractionHandler(handler);
    }
  }

  override async start(): Promise<void> {}

  override async stop(): Promise<void> {
    const workers = [...this.workers.values()];
    this.workers.clear();
    this.starting.clear();
    await Promise.all(workers.map((worker) => worker.stop()));
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const worker = await this.workerForCwd(options.cwd);
    return worker.createSession(options);
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const worker = await this.workerForCwd(cwd);
    return worker.loadSession(sessionId, cwd);
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const worker = await this.workerForCwd('');
    return worker.listSessions(options);
  }

  override onEvent(handler: (event: EngineEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.options.executablePath ?? this.command;
    return [
      {
        id: 'usage',
        label: 'Command Code usage',
        description: 'Open /usage inside Command Code TUI',
        slashCommand: 'usage',
        command,
        initialInput: '/usage\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'wrapped',
        label: 'Command Code wrapped',
        description: 'Open /wrapped inside Command Code TUI',
        slashCommand: 'wrapped',
        command,
        initialInput: '/wrapped\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'status',
        label: 'Command Code status',
        description: 'Show Command Code authentication status',
        slashCommand: 'status',
        command,
        args: ['status'],
      },
      {
        id: 'interactive',
        label: 'Command Code TUI',
        description: 'Open interactive Command Code CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Command Code',
        description: 'Run interactive login flow in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }

  private async workerForCwd(cwd: string): Promise<CommandCodeWorker> {
    const key = canonicalCwdKey(cwd);
    const existing = this.workers.get(key);
    if (existing) {
      return existing;
    }

    let starting = this.starting.get(key);
    if (!starting) {
      const worker = new CommandCodeWorker(this.options);
      worker.setInteractionHandler(this.interactionHandler);
      worker.onEvent((event) => {
        for (const listener of [...this.listeners]) {
          listener(event);
        }
      });
      starting = worker
        .start()
        .then(() => {
          this.workers.set(key, worker);
          return worker;
        })
        .catch(async (error: unknown) => {
          await worker.stop().catch(() => {});
          throw error;
        })
        .finally(() => {
          this.starting.delete(key);
        });
      this.starting.set(key, starting);
    }

    return starting;
  }
}

function canonicalCwdKey(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  value = value.replace(/\\/g, '/');
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  return /^[a-zA-Z]:/.test(value) ? value.toLowerCase() : value;
}
