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
  protected override readonly authMethodId = 'oauth-personal';
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    multiPhase: true,
    promptMedia: { image: true, audio: true, video: false },
  };

  protected override buildEnv(
    baseEnv: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv | undefined {
    if (
      !baseEnv['SSH_CONNECTION'] &&
      !baseEnv['SSH_CLIENT'] &&
      !baseEnv['SSH_TTY']
    ) {
      return undefined;
    }
    const env = { ...baseEnv };
    delete env['SSH_CONNECTION'];
    delete env['SSH_CLIENT'];
    delete env['SSH_TTY'];
    return env;
  }
}
