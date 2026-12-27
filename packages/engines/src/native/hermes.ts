import { join } from 'node:path';
import type { EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  resolveNativeCliCommand,
  type EngineConfigLocations,
  type EngineNativeContext,
} from './adapter.js';

export function resolveHermesHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['HERMES_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.hermes');
}

export class HermesNative extends EngineNative {
  readonly engineId = 'hermes';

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
