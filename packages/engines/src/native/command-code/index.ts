import { join } from 'node:path';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';
import { fetchCommandCodeQuota } from './quota.js';

export class CommandCodeNative extends EngineNative {
  readonly engineId = 'command-code';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const dir = join(resolveHomeDir(env), '.commandcode');
    return {
      configDirs: [dir],
      dataDirs: [dir],
    };
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    return fetchCommandCodeQuota({ env: context.env });
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'usage',
        label: 'Command Code usage',
        description: 'Open /usage inside Command Code TUI',
        slashCommand: 'usage',
        command,
        initialInput: '/usage\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'wrapped',
        label: 'Command Code wrapped',
        description: 'Open /wrapped inside Command Code TUI',
        slashCommand: 'wrapped',
        command,
        initialInput: '/wrapped\r',
        initialInputDelayMs: 1200,
      },
      {
        id: 'status',
        label: 'Command Code status',
        description: 'Show Command Code authentication status',
        slashCommand: 'status',
        command,
        args: ['status'],
      },
      {
        id: 'interactive',
        label: 'Command Code TUI',
        description: 'Open interactive Command Code CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Command Code',
        description: 'Run interactive login flow in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }
}

export {
  fetchCommandCodeQuota,
  parseCommandCodeQuotaPayload,
  type CommandCodeQuotaFetch,
  type CommandCodeQuotaPayload,
  type FetchCommandCodeQuotaOptions,
} from './quota.js';
