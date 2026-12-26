import type { EngineCapabilities, EngineSession } from '@morse/core';
import { extractLegacyPiUuid, PiNative } from '../native/pi/index.js';
import { AcpEngine, type AcpEngineOptions } from './engine.js';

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
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: AcpEngineOptions = {}) {
    super(options, new PiNative());
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    return super.loadSession(normalized, cwd);
  }

  override deleteSession(sessionId: string): Promise<void> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    return super.deleteSession(normalized);
  }
}
