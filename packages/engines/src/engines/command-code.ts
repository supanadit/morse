import type { EngineCapabilities } from '@morse/core';
import { AcpEngine } from '../acp/acp-engine.js';

export class EngineCommandCode extends AcpEngine {
  readonly id = 'command-code';
  readonly name = 'Command Code';
  readonly transport = 'acp';
  readonly command = 'command-code';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_COMMAND_CODE'];
  protected override readonly authMethodId = 'command-code-cli';
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: false,
    multiPhase: true,
    promptMedia: { image: true, audio: false, video: false },
  };
}
