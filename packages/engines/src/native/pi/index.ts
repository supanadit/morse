import { join } from 'node:path';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineModelOption,
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
} from '../adapter.js';
import { runPiRpcCompact } from '../compact-cli.js';
import {
  extractLegacyPiUuid,
  listPiConfigModels,
  listPiSessions,
  readPiSessionHistory,
  resolvePiJsonlPath,
  resolvePiModelLimits,
} from './history.js';

export class PiNative extends EngineNative {
  readonly engineId = 'pi';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const customAgentDir = env['PI_CODING_AGENT_DIR']?.trim();
    const agentDir = customAgentDir || join(resolveHomeDir(env), '.pi', 'agent');
    const customSessionDir = env['PI_CODING_AGENT_SESSION_DIR']?.trim();
    return {
      configDirs: [agentDir],
      dataDirs: [customSessionDir || join(agentDir, 'sessions')],
    };
  }

  override resolveModelMetadata(
    modelId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): EngineModelMetadata | undefined {
    return resolvePiModelLimits(modelId, env);
  }

  override listModels(env?: NodeJS.ProcessEnv): EngineModelOption[] {
    return listPiConfigModels(env);
  }

  override async listSessions(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[]> {
    return listPiSessions(options, env);
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readPiSessionHistory(sessionId, options);
  }

  resolveSessionFile(
    sessionId: string,
    file?: string,
    env?: NodeJS.ProcessEnv,
  ): string | undefined {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    return resolvePiJsonlPath(normalized, file, env);
  }

  override async compactSession(
    context: EngineNativeContext,
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    const filePath = resolvePiJsonlPath(normalized, options?.file, context.env);
    if (!filePath) {
      throw new Error(`Pi session file not found for ${normalized}`);
    }
    return runPiRpcCompact({
      command: resolveNativeCliCommand(context.command, ['pi-acp'], 'pi'),
      args: ['--mode', 'rpc', '--session', filePath],
      cwd,
      instructions: options?.instructions,
      env: context.env,
    });
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = resolveNativeCliCommand(context.command, ['pi-acp'], 'pi');
    return [
      {
        id: 'config',
        label: 'Pi config',
        description: 'Open Pi TUI to enable or disable package resources',
        slashCommand: 'config',
        command,
        args: ['config'],
      },
      {
        id: 'interactive',
        label: 'Pi TUI',
        description: 'Open interactive Pi CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'Pi auth',
        description: 'Manage Pi login credentials and provider readiness',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'Pi MCP',
        description: 'Manage Pi MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }
}

export {
  extractLegacyPiUuid,
  listPiConfigModels,
  listPiSessions,
  readPiSessionHistory,
  resolvePiJsonlPath,
  resolvePiModelLimits,
} from './history.js';
