import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
} from '@morse/core';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import { execCliFile } from '../../transport/spawn-cli.js';
import {
  EngineNative,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import { runHeadlessCliCompact } from '../shared/compact-cli.js';
import {
  readAntigravitySessionHistory,
  resolveAntigravityConfigDir,
  resolveAntigravityTranscriptPath,
} from './history.js';
import { parseAntigravityQuotaOutput } from './quota.js';

const QUOTA_TIMEOUT_MS = 15_000;
const QUOTA_MAX_BUFFER_BYTES = 1024 * 1024;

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
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readAntigravitySessionHistory(sessionId, { ...options, env });
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    const { stdout } = await execCliFile(
      context.command,
      ['usage', '--json'],
      {
        env: context.env,
        timeout: QUOTA_TIMEOUT_MS,
        maxBuffer: QUOTA_MAX_BUFFER_BYTES,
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

export {
  parseAntigravityQuotaOutput,
  readAntigravitySessionHistory,
  resolveAntigravityConfigDir,
  resolveAntigravityTranscriptPath,
};
