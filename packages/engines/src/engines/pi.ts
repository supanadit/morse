import { EngineCLI, type EngineCapabilities } from '@morse/core';

export class EnginePi extends EngineCLI {
  readonly id = 'pi';
  readonly name = 'Pi';
  readonly transport = 'acp';
  readonly command = 'pi-acp';
  override readonly envs = ['BINARY_PATH_ACP_PI'];
  override readonly knownDirectories = ['.pi/agent/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: false,
    messageFork: true,
    multiPhase: false,
  };
}
