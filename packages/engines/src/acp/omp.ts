import type { EngineCapabilities } from '@morse/core';
import { OmpNative } from '../native/omp/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

/**
 * Oh My Pi (`omp acp`) — a Pi fork that speaks ACP over stdio.
 *
 * Discovery covers the standalone installer locations (`~/.local/bin` on
 * macOS/Linux, `%LOCALAPPDATA%\omp` on Windows) in case the editor did not
 * inherit the user's shell `PATH`.
 */
export class EngineOmp extends AcpEngine {
  readonly id = 'omp';
  readonly name = 'Oh My Pi';
  readonly transport = 'acp';
  readonly command = 'omp';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_OMP'];
  override readonly knownDirectories = ['.local/bin', 'AppData/Local/omp'];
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
    super(options, new OmpNative());
  }
}
