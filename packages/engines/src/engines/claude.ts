import type {
  EngineCapabilities,
  EngineCompactOptions,
  EngineCompactResult,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { AcpEngine } from '../acp/acp-engine.js';
import { runHeadlessCliCompact } from './compact-cli.js';

/**
 * Claude Code via `claude-agent-acp` (`@agentclientprotocol/claude-agent-acp`),
 * an ACP stdio bridge wrapping the Claude Agent SDK.
 */
export class EngineClaude extends AcpEngine {
  readonly id = 'claude';
  readonly name = 'Claude Code';
  readonly transport = 'acp';
  readonly command = 'claude-agent-acp';
  override readonly envs = ['BINARY_PATH_ACP_CLAUDE'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    multiPhase: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  override async compactSession(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const trimmed = options?.instructions?.trim();
    const prompt = trimmed ? `/compact ${trimmed}` : '/compact';
    return runHeadlessCliCompact({
      command: 'claude',
      args: ['-r', sessionId, '-p', prompt],
      cwd,
      env: this.executableEnv ?? process.env,
    });
  }

  override getTuiActions(): EngineTuiAction[] {
    return [
      {
        id: 'interactive',
        label: 'Claude Code TUI',
        description: 'Open interactive Claude Code CLI in a modal',
        command: 'claude',
      },
      {
        id: 'mcp',
        label: 'Claude Code MCP',
        description: 'Manage Claude Code MCP servers',
        slashCommand: 'mcp',
        command: 'claude',
        args: ['mcp'],
      },
    ];
  }
}
