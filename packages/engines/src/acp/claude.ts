import type { EngineCapabilities } from '@morse/core';
import { ClaudeNative } from '../native/claude/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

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
    quota: true,
    tui: true,
    nativeCompact: true,
    unsolicitedUpdates: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new ClaudeNative());
  }
}
