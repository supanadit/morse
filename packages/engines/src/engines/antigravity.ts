import type { EngineCapabilities } from '@morse/core';
import { AcpEngine } from '../acp/acp-engine.js';

export class EngineAntigravity extends AcpEngine {
  readonly id = 'agy';
  readonly name = 'Antigravity';
  readonly transport = 'acp';
  readonly command = 'agy';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_ANTIGRAVITY'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    multiPhase: true,
  };
}
