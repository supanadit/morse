import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
} from '@morse/core';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
  EngineTuiAction,
} from '@morse/protocol';
import {
  EngineNative,
  type EngineConfigLocations,
  type EngineNativeContext,
} from './adapter.js';
import {
  readAntigravitySessionHistory,
  resolveAntigravityConfigDir,
  resolveAntigravityTranscriptPath,
} from './antigravity-history.js';
import { runHeadlessCliCompact } from './compact-cli.js';

export {
  readAntigravitySessionHistory,
  resolveAntigravityConfigDir,
  resolveAntigravityTranscriptPath,
};

const execFileAsync = promisify(execFile);
const QUOTA_TIMEOUT_MS = 15_000;
const QUOTA_MAX_BUFFER_BYTES = 1024 * 1024;

interface RawAgyUsageBucket {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawAgyUsageGroup {
  name?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface RawAgyUsageOutput {
  status?: unknown;
  command?: {
    name?: unknown;
    data?: {
      description?: unknown;
      groups?: unknown;
    };
  };
}

/**
 * Parses the structured JSON emitted by `agy usage --json` into a normalized
 * `EngineQuota` snapshot. Returns `undefined` when the payload has no groups.
 */
export function parseAntigravityQuotaOutput(
  stdout: string,
  fetchedAt = new Date().toISOString(),
): EngineQuota | undefined {
  let parsed: RawAgyUsageOutput;
  try {
    parsed = JSON.parse(stdout) as RawAgyUsageOutput;
  } catch {
    return undefined;
  }

  const data = parsed?.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    return undefined;
  }

  const groups: EngineQuotaGroup[] = [];
  for (const rawGroup of data.groups as RawAgyUsageGroup[]) {
    if (
      !rawGroup ||
      typeof rawGroup.name !== 'string' ||
      !Array.isArray(rawGroup.buckets)
    ) {
      continue;
    }

    const buckets: EngineQuotaBucket[] = [];
    for (const rawBucket of rawGroup.buckets as RawAgyUsageBucket[]) {
      if (
        !rawBucket ||
        typeof rawBucket.id !== 'string' ||
        typeof rawBucket.name !== 'string' ||
        typeof rawBucket.remaining_fraction !== 'number' ||
        !Number.isFinite(rawBucket.remaining_fraction)
      ) {
        continue;
      }

      const remainingFraction = Math.min(
        1,
        Math.max(0, rawBucket.remaining_fraction),
      );
      buckets.push({
        id: rawBucket.id,
        name: rawBucket.name,
        ...(typeof rawBucket.description === 'string'
          ? { description: rawBucket.description }
          : {}),
        ...(typeof rawBucket.window === 'string'
          ? { window: rawBucket.window }
          : {}),
        remainingFraction,
        ...(typeof rawBucket.reset_time === 'string' &&
        rawBucket.reset_time.length > 0
          ? { resetTime: rawBucket.reset_time }
          : {}),
      });
    }

    if (buckets.length > 0) {
      groups.push({
        name: rawGroup.name,
        ...(typeof rawGroup.description === 'string'
          ? { description: rawGroup.description }
          : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    return undefined;
  }

  return {
    engineId: 'agy',
    ...(typeof data.description === 'string'
      ? { description: data.description }
      : {}),
    groups,
    fetchedAt,
  };
}

export class AntigravityNative extends EngineNative {
  readonly engineId = 'agy';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const dir = resolveAntigravityConfigDir(env);
    return {
      configDirs: [dir],
      dataDirs: [dir],
    };
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readAntigravitySessionHistory(sessionId, options);
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    const { stdout } = await execFileAsync(
      context.command,
      ['usage', '--json'],
      {
        env: context.env,
        timeout: QUOTA_TIMEOUT_MS,
        maxBuffer: QUOTA_MAX_BUFFER_BYTES,
        windowsHide: true,
        ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(context.command)
          ? { shell: true }
          : {}),
      },
    );
    return parseAntigravityQuotaOutput(stdout);
  }

  override async compactSession(
    context: EngineNativeContext,
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const trimmed = options?.instructions?.trim();
    const prompt = trimmed ? `/compact ${trimmed}` : '/compact';
    return runHeadlessCliCompact({
      command: context.command,
      args: ['-r', sessionId, '-p', prompt, '--output-format', 'text'],
      cwd,
      env: context.env,
    });
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'usage',
        label: 'Antigravity usage',
        description: 'Open agy usage in terminal modal',
        slashCommand: 'usage',
        command,
        args: ['usage'],
      },
      {
        id: 'interactive',
        label: 'Antigravity TUI',
        description: 'Open interactive Antigravity CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Antigravity',
        description: 'Run interactive login flow in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }
}
