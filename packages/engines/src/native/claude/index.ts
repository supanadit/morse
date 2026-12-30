import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import { runHeadlessCliCompact } from '../shared/compact-cli.js';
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
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readClaudeSessionHistory(sessionId, { ...options, env });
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
      command: resolveNativeCliCommand(
        context.command,
        ['claude-agent-acp'],
        'claude',
      ),
      args: ['-r', sessionId, '-p', prompt],
      cwd,
      env: context.env,
    });
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = resolveNativeCliCommand(
      context.command,
      ['claude-agent-acp'],
      'claude',
    );
    return [
      {
        id: 'interactive',
        label: 'Claude Code TUI',
        description: 'Open interactive Claude Code CLI in a modal',
        command,
      },
      {
        id: 'mcp',
        label: 'Claude Code MCP',
        description: 'Manage Claude Code MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
      {
        id: 'login',
        label: 'Sign in to Claude Code',
        description: 'Manage Claude Code authentication',
        slashCommand: 'login',
        command,
        args: ['auth', 'login'],
      },
    ];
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
