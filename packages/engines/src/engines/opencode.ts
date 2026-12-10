import { EngineCLI, type EngineCapabilities } from '@morse/core';

export class EngineOpenCode extends EngineCLI {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly transport = 'acp';
  readonly command = 'opencode';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_OPENCODE'];
  override readonly knownDirectories = ['.opencode/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: true,
    messageFork: true,
    multiPhase: true,
  };
}
