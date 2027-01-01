import type {
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
} from '@morse/core';
import type {
  EngineTuiAction,
  SessionBackgroundTask,
  StopBackgroundTaskResponse,
} from '@morse/protocol';
import {
  EngineNative,
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import {
  readHermesCompactionSummary,
  resolveHermesTranscriptTarget,
} from './compaction.js';
import {
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
} from './history.js';
import { resolveHermesHome } from './paths.js';
import {
  listHermesBackgroundTasks,
  stopHermesBackgroundTask,
  watchHermesBackgroundTasks,
} from './processes.js';

export {
  listHermesBackgroundTasks,
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
  resolveHermesHome,
  resolveHermesTranscriptTarget,
  stopHermesBackgroundTask,
  watchHermesBackgroundTasks,
};

export class HermesNative extends EngineNative {
  readonly engineId = 'hermes';

  override async readHistory(
    sessionId: string,
    _options?: EngineReadHistoryOptions,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<EngineSessionHistory | undefined> {
    return readHermesSessionHistory(sessionId, env);
  }

  override async listBackgroundTasks(
    context: EngineNativeContext,
    sessionId: string,
  ): Promise<SessionBackgroundTask[] | undefined> {
    return listHermesBackgroundTasks(sessionId, context.env);
  }

  override watchBackgroundTasks(
    context: EngineNativeContext,
    _sessionId: string,
    onChange: () => void,
  ): () => void {
    return watchHermesBackgroundTasks(onChange, context.env);
  }

  override async stopBackgroundTask(
    context: EngineNativeContext,
    _sessionId: string,
    taskId: string,
    options?: { force?: boolean; cwd?: string },
  ): Promise<StopBackgroundTaskResponse | undefined> {
    return stopHermesBackgroundTask(taskId, {
      force: options?.force,
      env: context.env,
    });
  }

  override async readCompactionSummary(
    context: EngineNativeContext,
    sessionId: string,
    replyText?: string,
  ): Promise<EngineCompactResult | undefined> {
    return readHermesCompactionSummary(sessionId, replyText, context.env);
  }

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const home = resolveHermesHome(env);
    return {
      configDirs: [home],
      dataDirs: [home],
    };
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = resolveNativeCliCommand(
      context.command,
      ['hermes-acp'],
      'hermes',
    );
    return [
      {
        id: 'interactive',
        label: 'Hermes Agent TUI',
        description: 'Open interactive Hermes Agent CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'Hermes Auth',
        description: 'Manage Hermes Agent authentication and credentials in terminal',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'model',
        label: 'Hermes Model',
        description: 'Configure Hermes Agent provider and model in terminal',
        slashCommand: 'model',
        command,
        args: ['model'],
      },
      {
        id: 'mcp',
        label: 'Hermes MCP',
        description: 'List configured Hermes Agent MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp', 'list'],
      },
    ];
  }
}
