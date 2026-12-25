import type { EngineCapabilities } from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { OpenCodeNative } from '../native/opencode/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

export class EngineOpenCode extends AcpEngine {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly transport = 'acp';
  readonly command = 'opencode';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_OPENCODE'];
  override readonly knownDirectories = ['.opencode/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: true,
    messageFork: true,
    quota: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new OpenCodeNative());
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'stats',
        label: 'OpenCode usage stats',
        description: 'Show shareable usage statistics in terminal modal',
        slashCommand: 'stats',
        command,
        args: ['stats'],
      },
      {
        id: 'interactive',
        label: 'OpenCode TUI',
        description: 'Open interactive OpenCode CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'OpenCode auth',
        description: 'Manage integrations and credentials',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'OpenCode MCP',
        description: 'Manage MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }
}
