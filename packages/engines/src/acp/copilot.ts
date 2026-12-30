import type { EngineCapabilities } from '@morse/core';
import { CopilotNative } from '../native/copilot/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

/**
 * GitHub Copilot CLI (`copilot --acp`), which speaks ACP natively over stdio.
 *
 * Uses the existing terminal sign-in (`copilot login`) or configured BYOK
 * providers rather than invoking interactive ACP `authenticate`.
 */
export class EngineCopilot extends AcpEngine {
  readonly id = 'copilot';
  readonly name = 'GitHub Copilot';
  readonly transport = 'acp';
  readonly command = 'copilot';
  override readonly args = ['--acp'];
  override readonly envs = ['BINARY_PATH_ACP_COPILOT'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: false,
    tui: true,
    unsolicitedUpdates: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new CopilotNative());
  }
}
