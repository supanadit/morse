import type {
  EngineCapabilities,
  EngineSession,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import { AcpEngine } from '../acp/acp-engine.js';
import {
  readOpenCodeSessionHistory,
  readOpenCodeSessionLineage,
  resolveOpenCodeModelLimits,
} from './opencode-history.js';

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
    promptMedia: { image: true, audio: false, video: false },
  };

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const session = await super.createSession(options);
    enrichModels(session);
    return session;
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const session = await super.loadSession(sessionId, cwd);
    enrichModels(session);
    return session;
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const sessions = await super.listSessions(options);
    const lineage = readOpenCodeSessionLineage();
    if (lineage.size === 0) {
      return sessions;
    }
    return sessions.map((session) => {
      const info = lineage.get(session.sessionId);
      if (!info) {
        return session;
      }
      return {
        ...session,
        parentSessionId: info.parentSessionId,
        ...(info.subagent ? { subagent: true } : {}),
        origin: info.origin,
      };
    });
  }

  override async readHistory(
    sessionId: string,
  ): Promise<EngineSessionHistory | undefined> {
    return readOpenCodeSessionHistory(sessionId);
  }
}

function enrichModels(session: EngineSession): void {
  for (const model of session.models) {
    const limits = resolveOpenCodeModelLimits(model.id);
    if (limits?.provider) model.provider = limits.provider;
    if (limits?.name) model.name = limits.name;
    if (limits?.contextWindow) model.contextWindow = limits.contextWindow;
    if (limits?.outputLimit) model.outputLimit = limits.outputLimit;
    if (limits?.capabilities?.length) model.capabilities = limits.capabilities;
    if (!model.provider && model.id.includes('/')) {
      const slash = model.id.indexOf('/');
      model.provider = model.id.slice(0, slash);
    }
    if (model.provider && model.name.startsWith(`${model.provider}/`)) {
      model.name = model.name.slice(model.provider.length + 1);
    }
  }
}
