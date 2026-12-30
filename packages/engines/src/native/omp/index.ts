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
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import { execCliFile } from '../../transport/spawn-cli.js';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import {
  listPiSessions,
  readPiSessionHistory,
  resolvePiJsonlPath,
} from '../pi/index.js';
import { runPiRpcCompact } from '../shared/compact-cli.js';
import { parseOmpModelsOutput } from './models.js';
import { parseOmpUsageOutput } from './quota.js';

const OMP_CLI_TIMEOUT_MS = 15_000;
const OMP_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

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
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readPiSessionHistory(sessionId, {
      ...options,
      env,
      sessionsRoot: join(this.resolveAgentDir(env), 'sessions'),
    });
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    const { stdout } = await execCliFile(
      context.command,
      ['usage', '--json', '--redact'],
      {
        env: context.env,
        timeout: OMP_CLI_TIMEOUT_MS,
        maxBuffer: OMP_CLI_MAX_BUFFER_BYTES,
      },
    );
    return parseOmpUsageOutput(stdout);
  }

  async fetchModels(
    context: EngineNativeContext,
  ): Promise<EngineModelOption[]> {
    const { stdout } = await execCliFile(
      context.command,
      ['models', '--json'],
      {
        env: context.env,
        timeout: OMP_CLI_TIMEOUT_MS,
        maxBuffer: OMP_CLI_MAX_BUFFER_BYTES,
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

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'usage',
        label: 'Oh My Pi usage',
        description: 'Show provider usage limits in terminal modal',
        slashCommand: 'usage',
        command,
        args: ['usage'],
      },
      {
        id: 'interactive',
        label: 'Oh My Pi TUI',
        description: 'Open interactive Oh My Pi CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Oh My Pi',
        description: 'Log in to a model provider in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }
}

export { parseOmpModelsOutput } from './models.js';
export { parseOmpUsageOutput } from './quota.js';
