import { EngineCLI, type EngineCapabilities } from '@morse/core';

export class EngineAntigravity extends EngineCLI {
  readonly id = 'agy';
  readonly name = 'Antigravity';
  readonly transport = 'acp';
  readonly command = 'agy';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_ANTIGRAVITY'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: false,
    messageFork: true,
    multiPhase: true,
  };
}
