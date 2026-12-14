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

  protected override buildEnv(): NodeJS.ProcessEnv | undefined {
    if (
      !process.env['SSH_CONNECTION'] &&
      !process.env['SSH_CLIENT'] &&
      !process.env['SSH_TTY']
    ) {
      return undefined;
    }
    const env = { ...process.env };
    delete env['SSH_CONNECTION'];
    delete env['SSH_CLIENT'];
    delete env['SSH_TTY'];
    return env;
  }
}
