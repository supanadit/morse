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
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
} from '../adapter.js';
import { runPiRpcCompact } from '../shared/compact-cli.js';
import {
  listPiConfigModels,
  resolvePiModelLimits,
} from './models.js';
import {
  extractLegacyPiUuid,
  resolvePiAgentDir,
  resolvePiJsonlPath,
  resolvePiSessionsRoot,
} from './paths.js';
import { listPiSessions } from './sessions.js';
import { readPiSessionHistory } from './transcript.js';

export class PiNative extends EngineNative {
  readonly engineId = 'pi';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    return {
      configDirs: [resolvePiAgentDir(env)],
      dataDirs: [resolvePiSessionsRoot(env)],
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
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readPiSessionHistory(sessionId, { ...options, env });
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
  listPiConfigModels,
  resolvePiModelLimits,
} from './models.js';
export {
  extractLegacyPiUuid,
  resolvePiJsonlPath,
} from './paths.js';
export { listPiSessions } from './sessions.js';
export { readPiSessionHistory } from './transcript.js';
