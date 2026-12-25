import { join } from 'node:path';
import {
  extractLegacyPiUuid,
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineModelOption,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
} from '../adapter.js';
import { runPiRpcCompact } from '../compact-cli.js';
import {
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
      command: 'pi',
      args: ['--mode', 'rpc', '--session', filePath],
      cwd,
      instructions: options?.instructions,
      env: context.env,
    });
  }
}

export {
  listPiConfigModels,
  listPiSessions,
  readPiSessionHistory,
  resolvePiJsonlPath,
  resolvePiModelLimits,
} from './history.js';
