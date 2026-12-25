import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota } from '@morse/protocol';
import {
  EngineNative,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import { runHeadlessCliCompact } from '../compact-cli.js';
import {
  listClaudeSessions,
  readClaudeSessionHistory,
  resolveClaudeConfigDir,
  resolveClaudeProjectsRoot,
} from './history.js';
import { fetchClaudeQuota } from './quota.js';

export class ClaudeNative extends EngineNative {
  readonly engineId = 'claude';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    return {
      configDirs: [resolveClaudeConfigDir(env)],
      dataDirs: [resolveClaudeProjectsRoot(env)],
    };
  }

  override async listSessions(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[]> {
    return listClaudeSessions(options, env);
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readClaudeSessionHistory(sessionId, options);
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    return fetchClaudeQuota({ env: context.env });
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
      command: 'claude',
      args: ['-r', sessionId, '-p', prompt],
      cwd,
      env: context.env,
    });
  }
}

export {
  listClaudeSessions,
  readClaudeSessionHistory,
  resolveClaudeConfigDir,
  resolveClaudeProjectsRoot,
  resolveClaudeSessionJsonlPath,
} from './history.js';
export {
  fetchClaudeQuota,
  parseClaudeUsagePayload,
  type ClaudeQuotaFetch,
  type FetchClaudeQuotaOptions,
} from './quota.js';
