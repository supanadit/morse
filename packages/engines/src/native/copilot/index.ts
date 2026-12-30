import { join } from 'node:path';
import type { EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineNativeContext,
} from '../adapter.js';

export function resolveCopilotHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['COPILOT_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.copilot');
}

export class CopilotNative extends EngineNative {
  readonly engineId = 'copilot';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const home = resolveCopilotHome(env);
    return {
      configDirs: [home],
      dataDirs: [join(home, 'session-state')],
    };
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'interactive',
        label: 'GitHub Copilot TUI',
        description: 'Open interactive GitHub Copilot CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to GitHub Copilot',
        description: 'Authenticate with GitHub Copilot CLI in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
      {
        id: 'mcp',
        label: 'GitHub Copilot MCP',
        description: 'List configured GitHub Copilot MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp', 'list'],
      },
    ];
  }
}
