import { join } from 'node:path';
import type {
  EngineModelOption,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import { CodexAppServerClient } from '../../rpc/codex-client.js';
import {
  EngineNative,
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
} from '../adapter.js';
import {
  listCodexSessions,
  readCodexSessionHistory,
  resolveCodexSessionJsonlPath,
  resolveCodexSessionsRoot,
} from './history.js';
import {
  parseCodexConfigToml,
  readCodexConfig,
  resolveCodexHome,
  type CodexConfigSummary,
} from './models.js';
import { parseCodexRateLimitsResponse } from './quota.js';

export class CodexNative extends EngineNative {
  readonly engineId = 'codex';

  resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
    return resolveCodexHome(env);
  }

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const home = resolveCodexHome(env);
    return {
      configDirs: [home],
      dataDirs: [join(home, 'sessions')],
    };
  }

  readConfig(env: NodeJS.ProcessEnv = process.env): CodexConfigSummary {
    return readCodexConfig(env);
  }

  override resolveModelMetadata(
    modelId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): EngineModelMetadata | undefined {
    if (!modelId) return undefined;
    const config = readCodexConfig(env);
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
    const config = readCodexConfig(env);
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
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readCodexSessionHistory(sessionId, { ...options, env });
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    // When called via the ACP bridge (`codex-acp`), query the first-party
    // `codex` binary directly over `codex app-server --stdio`.
    const command = resolveNativeCliCommand(
      context.command,
      ['codex-acp'],
      'codex',
    );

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

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = resolveNativeCliCommand(
      context.command,
      ['codex-acp'],
      'codex',
    );
    return [
      {
        id: 'interactive',
        label: 'Codex TUI',
        description: 'Open interactive Codex CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Codex',
        description: 'Sign in or manage Codex authentication',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
      {
        id: 'mcp',
        label: 'Codex MCP',
        description: 'Manage Codex MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }
}

export {
  listCodexSessions,
  parseCodexConfigToml,
  parseCodexRateLimitsResponse,
  readCodexSessionHistory,
  resolveCodexSessionJsonlPath,
  resolveCodexSessionsRoot,
  type CodexConfigSummary,
};
