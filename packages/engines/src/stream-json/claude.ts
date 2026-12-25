import type { EngineCapabilities, EngineModelOption } from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { ClaudeNative } from '../native/claude/index.js';
import { StreamJsonEngine, type StreamJsonEngineOptions } from './engine.js';

/**
 * Claude Code engine speaking Claude's native bidirectional `stream-json`
 * NDJSON protocol over stdio (no `claude-agent-acp` bridge required), sharing
 * {@link ClaudeNative} for `~/.claude/projects/` history, session listing, and
 * compaction.
 */
export class EngineClaudeStreamJson extends StreamJsonEngine {
  readonly id = 'claude';
  readonly name = 'Claude Code';
  readonly transport = 'stream-json';
  readonly command = 'claude';
  override readonly args = [
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
  ];
  override readonly envs = ['BINARY_PATH_CLAUDE'];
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
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: StreamJsonEngineOptions = {}) {
    super(options, new ClaudeNative());
  }

  protected override get defaultModels(): EngineModelOption[] {
    return [
      { id: 'sonnet', name: 'Claude Sonnet', provider: 'anthropic' },
      { id: 'opus', name: 'Claude Opus', provider: 'anthropic' },
      { id: 'haiku', name: 'Claude Haiku', provider: 'anthropic' },
    ];
  }

  protected override get defaultModes(): EngineModelOption[] {
    return [
      { id: 'default', name: 'Default' },
      { id: 'acceptEdits', name: 'Accept Edits' },
      { id: 'plan', name: 'Plan' },
      { id: 'auto', name: 'Auto' },
    ];
  }

  protected override get defaultThinkingLevels(): EngineModelOption[] {
    return [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ];
  }

  protected override buildStreamArgs(params: {
    sessionId: string;
    resume: boolean;
    fork: boolean;
    modelId?: string;
    modeId?: string;
    thinkingLevel?: string;
  }): string[] {
    const args = [...this.args];
    if (params.resume) {
      args.push('--resume', params.sessionId);
      if (params.fork) {
        args.push('--fork-session');
      }
    } else if (params.sessionId) {
      args.push('--session-id', params.sessionId);
    }
    if (params.modelId) {
      args.push('--model', params.modelId);
    }
    if (params.modeId && params.modeId !== 'default') {
      args.push('--permission-mode', params.modeId);
    }
    if (params.thinkingLevel) {
      args.push('--effort', params.thinkingLevel);
    }
    return args;
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'interactive',
        label: 'Claude Code TUI',
        description: 'Open interactive Claude Code CLI in a modal',
        command,
      },
      {
        id: 'mcp',
        label: 'Claude Code MCP',
        description: 'Manage Claude Code MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
      {
        id: 'login',
        label: 'Sign in to Claude Code',
        description: 'Manage Claude Code authentication',
        slashCommand: 'login',
        command,
        args: ['auth', 'login'],
      },
    ];
  }
}
