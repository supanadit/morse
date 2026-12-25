import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  EngineCompactOptions,
  EngineCompactResult,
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
  type EngineNativeContext,
} from './adapter.js';
import { runPiRpcCompact } from './compact-cli.js';
import {
  listPiSessions,
  readPiSessionHistory,
  resolvePiJsonlPath,
} from './pi/history.js';

const execFileAsync = promisify(execFile);
const OMP_CLI_TIMEOUT_MS = 15_000;
const OMP_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

interface RawOmpModel {
  provider?: unknown;
  kind?: unknown;
  id?: unknown;
  selector?: unknown;
  name?: unknown;
  contextWindow?: unknown;
  maxTokens?: unknown;
  input?: unknown;
}

/**
 * Parses `omp models --json` output into normalized {@link EngineModelOption}s.
 * Non-chat auxiliary entries (`tiny`, `stt`, `tts`, `search`) are omitted when
 * a `kind` tag is explicitly set to something other than `chat` or `llm`.
 */
export function parseOmpModelsOutput(stdout: string): EngineModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['models'])
      ? ((parsed as Record<string, unknown>)['models'] as unknown[])
      : [];

  const models: EngineModelOption[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as RawOmpModel;
    const kind = asString(raw.kind)?.toLowerCase();
    if (kind && kind !== 'chat' && kind !== 'llm') {
      continue;
    }

    const provider = asString(raw.provider);
    const id = asString(raw.id);
    const selector = asString(raw.selector);
    const fullId =
      selector ?? (provider && id ? `${provider}/${id}` : id);
    if (!fullId || seen.has(fullId)) continue;
    seen.add(fullId);

    const name = asString(raw.name) ?? id ?? fullId;
    const contextWindow = asPositiveNumber(raw.contextWindow);
    const outputLimit = asPositiveNumber(raw.maxTokens);
    const capabilities = Array.isArray(raw.input)
      ? raw.input.filter((x): x is string => typeof x === 'string')
      : undefined;

    models.push({
      id: fullId,
      name,
      ...(provider ? { provider } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(outputLimit ? { outputLimit } : {}),
      ...(capabilities?.length ? { capabilities } : {}),
    });
  }

  return models;
}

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

export class OmpNative extends EngineNative {
  readonly engineId = 'omp';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const agentDir = this.resolveAgentDir(env);
    return {
      configDirs: [agentDir],
      dataDirs: [join(agentDir, 'sessions')],
    };
  }

  resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
    const custom = env['PI_CODING_AGENT_DIR']?.trim();
    return custom || join(resolveHomeDir(env), '.omp', 'agent');
  }

  resolveSessionFile(
    sessionId: string,
    file?: string,
    env?: NodeJS.ProcessEnv,
  ): string | undefined {
    return resolvePiJsonlPath(
      sessionId,
      file,
      env,
      join(this.resolveAgentDir(env), 'sessions'),
    );
  }

  override async listSessions(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[]> {
    return listPiSessions(
      options,
      env,
      join(this.resolveAgentDir(env), 'sessions'),
    );
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readPiSessionHistory(sessionId, {
      ...options,
      sessionsRoot: join(this.resolveAgentDir(), 'sessions'),
    });
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    const { stdout } = await execFileAsync(
      context.command,
      ['usage', '--json', '--redact'],
      {
        env: context.env,
        timeout: OMP_CLI_TIMEOUT_MS,
        maxBuffer: OMP_CLI_MAX_BUFFER_BYTES,
        windowsHide: true,
        ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(context.command)
          ? { shell: true }
          : {}),
      },
    );
    return parseOmpUsageOutput(stdout);
  }

  async fetchModels(
    context: EngineNativeContext,
  ): Promise<EngineModelOption[]> {
    const { stdout } = await execFileAsync(
      context.command,
      ['models', '--json'],
      {
        env: context.env,
        timeout: OMP_CLI_TIMEOUT_MS,
        maxBuffer: OMP_CLI_MAX_BUFFER_BYTES,
        windowsHide: true,
        ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(context.command)
          ? { shell: true }
          : {}),
      },
    );
    return parseOmpModelsOutput(stdout);
  }

  override async compactSession(
    context: EngineNativeContext,
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const target =
      this.resolveSessionFile(sessionId, options?.file, context.env) ??
      options?.file ??
      sessionId;
    return runPiRpcCompact({
      command: context.command,
      args: ['--mode', 'rpc', '--session', target],
      cwd,
      instructions: options?.instructions,
      env: context.env,
    });
  }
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

function parseIsoTime(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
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

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== undefined && n > 0 ? n : undefined;
}
