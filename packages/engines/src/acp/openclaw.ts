import type {
  EngineCapabilities,
  EngineSession,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import {
  OpenClawNative,
  extractOpenClawSessionIdentity,
  normalizeOpenClawSessionKey,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
} from '../native/openclaw/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

/**
 * OpenClaw (`openclaw acp`), a Gateway-backed ACP bridge over stdio.
 *
 * Connects to the configured OpenClaw Gateway (`openclaw onboard` /
 * `openclaw gateway`) rather than invoking interactive ACP `authenticate`.
 * Because `openclaw acp` does not advertise models or `session/set_model` in
 * ACP bridge mode, models are loaded via `openclaw models list --json` and
 * switched via `openclaw gateway call sessions.patch`.
 */
export class EngineOpenClaw extends AcpEngine {
  readonly id = 'openclaw';
  readonly name = 'OpenClaw';
  readonly transport = 'acp';
  readonly command = 'openclaw';
  override readonly args = ['acp'];
  override readonly envs = ['BINARY_PATH_ACP_OPENCLAW'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: false,
    tui: true,
    unsolicitedUpdates: true,
    promptMedia: { image: true, audio: false, video: false },
  };
  private readonly openClawNative: OpenClawNative;
  private readonly sessionKeyById = new Map<string, string>();

  constructor(options: AcpEngineOptions = {}) {
    const native = new OpenClawNative();
    super(options, native);
    this.openClawNative = native;
  }

  protected override loadSessionMeta(
    sessionId: string,
  ): Record<string, unknown> | undefined {
    const key =
      this.sessionKeyById.get(sessionId) ??
      normalizeOpenClawSessionKey(sessionId);
    return key && key !== sessionId ? { sessionKey: key } : undefined;
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const session = await super.createSession(options);
    await this.attachNativeModels(session);
    return session;
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const session = await super.loadSession(sessionId, cwd);
    if (session.replayEvents.length > 0) {
      const sanitized = sanitizeOpenClawReplayEvents(session.replayEvents);
      session.replayEvents.splice(0, session.replayEvents.length, ...sanitized);
    }
    await this.attachNativeModels(session);
    return session;
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const sessions = await super.listSessions(options);
    const byId = new Map<string, EngineSessionSummary>();
    for (const session of sessions) {
      const normalizedId =
        extractOpenClawSessionIdentity(session.sessionId) ?? session.sessionId;
      if (normalizedId !== session.sessionId) {
        this.sessionKeyById.set(normalizedId, session.sessionId);
      }
      const cleanedTitle = sanitizeOpenClawSessionTitle(
        session.title,
        session.sessionId,
      );
      const normalized: EngineSessionSummary = {
        ...session,
        sessionId: normalizedId,
      };
      if (cleanedTitle !== undefined) {
        normalized.title = cleanedTitle;
      } else {
        delete normalized.title;
      }
      const existing = byId.get(normalizedId);
      if (!existing || (!existing.title && normalized.title)) {
        byId.set(normalizedId, normalized);
      }
    }
    return [...byId.values()];
  }

  override async listNativeSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[] | undefined> {
    let sessions: EngineSessionSummary[];
    try {
      sessions = await this.openClawNative.listGatewaySessions(
        this.nativeContext(),
      );
    } catch {
      return undefined;
    }
    const cwdFilter = options?.cwd?.trim();
    const filtered = cwdFilter
      ? sessions.filter((session) => session.cwd === cwdFilter)
      : sessions;
    return filtered.sort((a, b) =>
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
    );
  }

  override async deleteSession(sessionId: string): Promise<void> {
    const normalizedId =
      extractOpenClawSessionIdentity(sessionId) ?? sessionId;
    const key =
      this.sessionKeyById.get(normalizedId) ??
      normalizeOpenClawSessionKey(sessionId);
    await this.openClawNative.deleteSession(this.nativeContext(), key);
    this.sessionKeyById.delete(normalizedId);
  }

  private async attachNativeModels(session: EngineSession): Promise<void> {
    if (session.models.length > 0) {
      return;
    }

    try {
      const catalog = await this.openClawNative.fetchModels(
        this.nativeContext(),
      );
      if (catalog.models.length > 0) {
        session.models.push(...catalog.models);
        if (!session.currentModelId && catalog.currentModelId) {
          session.currentModelId = catalog.currentModelId;
        }
      }
    } catch {
      // Keep session usable if native model discovery fails.
    }

    session.setModel = async (modelId: string) => {
      await this.openClawNative.setSessionModel(
        this.nativeContext(),
        this.sessionKeyById.get(session.id) ?? session.id,
        modelId,
      );
      session.currentModelId = modelId;
    };
  }
}
