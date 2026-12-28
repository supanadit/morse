import type { EngineCapabilities } from '@morse/core';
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
    unsolicitedUpdates: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new OpenCodeNative());
  }
}
