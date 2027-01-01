import type {
  EngineReadHistoryOptions,
  EngineSessionHistory,
  EngineSessionSummary,
} from '@morse/core';
import type {
  EngineTuiAction,
  SessionBackgroundTask,
  StopBackgroundTaskResponse,
} from '@morse/protocol';
import { execCliFile } from '../../transport/spawn-cli.js';
import {
  EngineNative,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import { asObject, asString } from '../shared/json.js';
import {
  buildOpenClawSessionHistoryFromEvents,
  decodeOpenClawTranscriptEvent,
  extractOpenClawSessionIdentity,
  normalizeOpenClawSessionKey,
  openClawGatewaySessionToSummary,
  parseOpenClawGatewaySessionsOutput,
  parseOpenClawModelsOutput,
  readOpenClawSessionHistory,
  readOpenClawSessionHistoryFromDb,
  resolveOpenClawStateDir,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
  stripOpenClawWorkingDirPrefix,
  type OpenClawGatewaySession,
  type OpenClawModelsCatalog,
  type OpenClawSessionHistoryOptions,
} from './history.js';
import {
  listOpenClawBackgroundTasks,
  parseOpenClawSessionProcessesResult,
  stopOpenClawBackgroundTask,
  type OpenClawSessionProcessesResult,
  type OpenClawSessionProcessSummary,
} from './processes.js';

const OPENCLAW_CLI_TIMEOUT_MS = 15_000;
const OPENCLAW_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_LIMIT = 5_000;

export class OpenClawNative extends EngineNative {
  readonly engineId = 'openclaw';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const stateDir = resolveOpenClawStateDir(env);
    return {
      configDirs: [stateDir],
      dataDirs: [stateDir],
    };
  }

  override async readHistory(
    sessionId: string,
    _options?: EngineReadHistoryOptions,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<EngineSessionHistory | undefined> {
    return readOpenClawSessionHistory(sessionId, env);
  }

  override async listBackgroundTasks(
    context: EngineNativeContext,
    sessionId: string,
  ): Promise<SessionBackgroundTask[] | undefined> {
    return listOpenClawBackgroundTasks(context, sessionId);
  }

  override async stopBackgroundTask(
    context: EngineNativeContext,
    sessionId: string,
    taskId: string,
  ): Promise<StopBackgroundTaskResponse | undefined> {
    return stopOpenClawBackgroundTask(context, sessionId, taskId);
  }

  async fetchModels(
    context: EngineNativeContext,
  ): Promise<OpenClawModelsCatalog> {
    const { stdout } = await execCliFile(
      context.command,
      ['models', 'list', '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    return parseOpenClawModelsOutput(stdout);
  }

  async setSessionModel(
    context: EngineNativeContext,
    sessionId: string,
    modelId: string,
  ): Promise<void> {
    const key = normalizeOpenClawSessionKey(sessionId);
    const params = JSON.stringify({ key, model: modelId });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.patch', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    try {
      const parsed = asObject(JSON.parse(stdout));
      if (parsed && parsed['ok'] === false) {
        const reason = asString(parsed['error']) ?? 'unknown error';
        throw new Error(`OpenClaw failed to set model: ${reason}`);
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        return;
      }
      throw error;
    }
  }

  /**
   * Lists Gateway sessions with `hasMessages` metadata, enabling reconcile to
   * skip blank placeholder sessions that never received any messages.
   */
  async listGatewaySessions(
    context: EngineNativeContext,
  ): Promise<EngineSessionSummary[]> {
    const params = JSON.stringify({ limit: OPENCLAW_GATEWAY_LIST_LIMIT });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.list', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_GATEWAY_LIST_MAX_BUFFER_BYTES,
      },
    );
    const summaries: EngineSessionSummary[] = [];
    for (const row of parseOpenClawGatewaySessionsOutput(stdout)) {
      const summary = openClawGatewaySessionToSummary(row);
      if (summary) {
        summaries.push(summary);
      }
    }
    return summaries;
  }

  /**
   * Permanently deletes a Gateway session by key. Used to clean up throwaway
   * model-probe sessions and to honour Morse session deletions.
   */
  async deleteSession(
    context: EngineNativeContext,
    sessionId: string,
  ): Promise<void> {
    const key = normalizeOpenClawSessionKey(sessionId);
    const params = JSON.stringify({ key, deleteTranscript: true });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.delete', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    try {
      const parsed = asObject(JSON.parse(stdout));
      if (parsed && parsed['ok'] === false) {
        const reason = asString(parsed['error']) ?? 'unknown error';
        throw new Error(`OpenClaw failed to delete session: ${reason}`);
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        return;
      }
      throw error;
    }
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'interactive',
        label: 'OpenClaw TUI',
        description: 'Open interactive OpenClaw terminal UI in a modal',
        command,
        args: ['tui'],
      },
      {
        id: 'onboard',
        label: 'OpenClaw Onboard',
        description: 'Run guided setup for OpenClaw auth, models, and Gateway',
        slashCommand: 'onboard',
        command,
        args: ['onboard'],
      },
      {
        id: 'auth',
        label: 'OpenClaw Auth',
        description: 'Manage OpenClaw model credentials in terminal',
        slashCommand: 'auth',
        command,
        args: ['models', 'auth'],
      },
      {
        id: 'mcp',
        label: 'OpenClaw MCP',
        description: 'List configured OpenClaw MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp', 'list'],
      },
    ];
  }
}

export {
  buildOpenClawSessionHistoryFromEvents,
  decodeOpenClawTranscriptEvent,
  extractOpenClawSessionIdentity,
  listOpenClawBackgroundTasks,
  normalizeOpenClawSessionKey,
  openClawGatewaySessionToSummary,
  parseOpenClawGatewaySessionsOutput,
  parseOpenClawModelsOutput,
  parseOpenClawSessionProcessesResult,
  readOpenClawSessionHistory,
  readOpenClawSessionHistoryFromDb,
  resolveOpenClawStateDir,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
  stopOpenClawBackgroundTask,
  stripOpenClawWorkingDirPrefix,
  type OpenClawGatewaySession,
  type OpenClawModelsCatalog,
  type OpenClawSessionHistoryOptions,
  type OpenClawSessionProcessesResult,
  type OpenClawSessionProcessSummary,
};
