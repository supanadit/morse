import type { EngineCapabilities } from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { CodexNative } from '../native/codex.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

/**
 * OpenAI Codex via `codex-acp` (`@agentclientprotocol/codex-acp`), an ACP
 * stdio bridge wrapping the Codex App Server.
 */
export class EngineCodex extends AcpEngine {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly transport = 'acp';
  readonly command = 'codex-acp';
  override readonly envs = ['BINARY_PATH_ACP_CODEX'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    quota: true,
    tui: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new CodexNative());
  }

  override getTuiActions(): EngineTuiAction[] {
    return [
      {
        id: 'interactive',
        label: 'Codex TUI',
        description: 'Open interactive Codex CLI in a modal',
        command: 'codex',
      },
      {
        id: 'login',
        label: 'Sign in to Codex',
        description: 'Sign in or manage Codex authentication',
        slashCommand: 'login',
        command: 'codex',
        args: ['login'],
      },
      {
        id: 'mcp',
        label: 'Codex MCP',
        description: 'Manage Codex MCP servers',
        slashCommand: 'mcp',
        command: 'codex',
        args: ['mcp'],
      },
    ];
  }
}
