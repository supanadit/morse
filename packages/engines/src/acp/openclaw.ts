import type {
  EngineCapabilities,
  EngineSession,
  EngineSessionOptions,
} from '@morse/core';
import { OpenClawNative } from '../native/openclaw.js';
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
    promptMedia: { image: true, audio: false, video: false },
  };
  private readonly openClawNative: OpenClawNative;

  constructor(options: AcpEngineOptions = {}) {
    const native = new OpenClawNative();
    super(options, native);
    this.openClawNative = native;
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
    await this.attachNativeModels(session);
    return session;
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
        session.id,
        modelId,
      );
      session.currentModelId = modelId;
    };
  }
}
