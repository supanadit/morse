import type {
  EngineCapabilities,
  EngineSessionHistory,
} from '@morse/core';
import { AcpEngine } from '../acp/acp-engine.js';
import { readOpenCodeSessionHistory } from './opencode-history.js';

export class EngineOpenCode extends AcpEngine {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly transport = 'acp';
  readonly command = 'opencode';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_OPENCODE'];
  override readonly knownDirectories = ['.opencode/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: true,
    messageFork: true,
    multiPhase: true,
  };

  override async readHistory(
    sessionId: string,
  ): Promise<EngineSessionHistory | undefined> {
    return readOpenCodeSessionHistory(sessionId);
  }
}
