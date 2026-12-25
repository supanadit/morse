import type { EngineCapabilities } from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import {
  AntigravityNative,
  parseAntigravityQuotaOutput,
} from '../native/antigravity.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

export { parseAntigravityQuotaOutput };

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
    quota: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: true, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new AntigravityNative());
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'usage',
        label: 'Antigravity usage',
        description: 'Open agy usage in terminal modal',
        slashCommand: 'usage',
        command,
        args: ['usage'],
      },
      {
        id: 'interactive',
        label: 'Antigravity TUI',
        description: 'Open interactive Antigravity CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Antigravity',
        description: 'Run interactive login flow in terminal',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
    ];
  }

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
