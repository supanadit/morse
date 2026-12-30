import type { EngineCapabilities } from '@morse/core';
import { HermesNative } from '../native/hermes/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

/**
 * Hermes Agent (`hermes acp`), a Python coding agent that speaks ACP natively
 * over stdio.
 *
 * Uses existing local Hermes credentials (`~/.hermes/`, configured via
 * `hermes auth` or `hermes model`) rather than invoking interactive ACP
 * `authenticate`.
 */
export class EngineHermes extends AcpEngine {
  readonly id = 'hermes';
  readonly name = 'Hermes Agent';
  readonly transport = 'acp';
  readonly command = 'hermes';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_HERMES'];
  override readonly knownDirectories = [
    '.local/bin',
    '.hermes/hermes-agent/.hermes/bin',
  ];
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
    super(options, new HermesNative());
  }
}
