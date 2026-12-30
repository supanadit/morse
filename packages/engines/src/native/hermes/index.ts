import type {
  EngineCompactResult,
  EngineReadHistoryOptions,
  EngineSessionHistory,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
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

export {
  readHermesSessionHistory,
  readHermesSessionHistoryFromDb,
  resolveHermesHome,
  resolveHermesTranscriptTarget,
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
