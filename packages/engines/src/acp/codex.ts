import type { EngineCapabilities } from '@morse/core';
import { CodexNative } from '../native/codex/index.js';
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
    unsolicitedUpdates: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new CodexNative());
  }
}
