import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  EngineCapabilities,
  EngineCompactOptions,
  EngineCompactResult,
} from '@morse/core';
import type {
  EngineQuota,
  EngineQuotaBucket,
  EngineQuotaGroup,
  EngineTuiAction,
} from '@morse/protocol';
import { AcpEngine } from '../acp/acp-engine.js';
import { runHeadlessCliCompact } from './compact-cli.js';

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

export class EngineAntigravity extends AcpEngine {
  readonly id = 'agy';
  readonly name = 'Antigravity';
  readonly transport = 'acp';
  readonly command = 'agy';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_ANTIGRAVITY'];
  override readonly knownDirectories = ['.local/bin'];
  protected override readonly authMethodId = 'oauth-personal';
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    multiPhase: true,
    quota: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: true, video: false },
  };

  override async getQuota(): Promise<EngineQuota | undefined> {
    const env = this.executableEnv ?? process.env;
    const { stdout } = await execFileAsync(
      this.executableCommand,
      ['usage', '--json'],
      {
        env,
        timeout: QUOTA_TIMEOUT_MS,
        maxBuffer: QUOTA_MAX_BUFFER_BYTES,
      },
    );
    return parseAntigravityQuotaOutput(stdout);
  }

  override async compactSession(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const trimmed = options?.instructions?.trim();
    const prompt = trimmed ? `/compact ${trimmed}` : '/compact';
    const baseEnv = this.executableEnv ?? process.env;
    const env = this.buildEnv(baseEnv) ?? baseEnv;
    return runHeadlessCliCompact({
      command: this.executableCommand,
      args: ['-r', sessionId, '-p', prompt, '--output-format', 'text'],
      cwd,
      env,
    });
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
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

  protected override buildEnv(
    baseEnv: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv | undefined {
    if (
      !baseEnv['SSH_CONNECTION'] &&
      !baseEnv['SSH_CLIENT'] &&
      !baseEnv['SSH_TTY']
    ) {
      return undefined;
    }
    const env = { ...baseEnv };
    delete env['SSH_CONNECTION'];
    delete env['SSH_CLIENT'];
    delete env['SSH_TTY'];
    return env;
  }
}
