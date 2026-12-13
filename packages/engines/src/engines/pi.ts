import {
  extractLegacyPiUuid,
  type EngineCapabilities,
  type EngineReadHistoryOptions,
  type EngineSession,
  type EngineSessionHistory,
  type EngineSessionOptions,
} from '@morse/core';
import { AcpEngine } from '../acp/acp-engine.js';
import { readPiSessionHistory, resolvePiModelLimits } from './pi-history.js';

export class EnginePi extends AcpEngine {
  readonly id = 'pi';
  readonly name = 'Pi';
  readonly transport = 'acp';
  readonly command = 'pi-acp';
  override readonly envs = ['BINARY_PATH_ACP_PI'];
  override readonly knownDirectories = ['.pi/agent/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    multiPhase: false,
  };

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const session = await super.createSession(options);
    enrichPiModels(session);
    return session;
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    const session = await super.loadSession(normalized, cwd);
    enrichPiModels(session);
    return session;
  }

  override deleteSession(sessionId: string): Promise<void> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    return super.deleteSession(normalized);
  }

  override async readHistory(
    sessionId: string,
    options?: EngineReadHistoryOptions,
  ): Promise<EngineSessionHistory | undefined> {
    return readPiSessionHistory(sessionId, options);
  }
}

function enrichPiModels(session: EngineSession): void {
  for (const model of session.models) {
    const limits = resolvePiModelLimits(model.id);
    if (limits?.contextWindow) model.contextWindow = limits.contextWindow;
    if (limits?.outputLimit) model.outputLimit = limits.outputLimit;
  }
}
