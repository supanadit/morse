import {
  extractLegacyPiUuid,
  type EngineCapabilities,
  type EngineSession,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { PiNative } from '../native/pi/index.js';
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

  override getTuiActions(): EngineTuiAction[] {
    return [
      {
        id: 'config',
        label: 'Pi config',
        description: 'Open Pi TUI to enable or disable package resources',
        slashCommand: 'config',
        command: 'pi',
        args: ['config'],
      },
      {
        id: 'interactive',
        label: 'Pi TUI',
        description: 'Open interactive Pi CLI in a modal',
        command: 'pi',
      },
      {
        id: 'auth',
        label: 'Pi auth',
        description: 'Manage Pi login credentials and provider readiness',
        slashCommand: 'auth',
        command: 'pi',
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'Pi MCP',
        description: 'Manage Pi MCP servers',
        slashCommand: 'mcp',
        command: 'pi',
        args: ['mcp'],
      },
    ];
  }
}
