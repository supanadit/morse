import {
  extractLegacyPiUuid,
  type EngineCapabilities,
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineReadHistoryOptions,
  type EngineSession,
  type EngineSessionHistory,
  type EngineSessionOptions,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { AcpEngine } from '../acp/acp-engine.js';
import { runPiRpcCompact } from './compact-cli.js';
import {
  readPiSessionHistory,
  resolvePiJsonlPath,
  resolvePiModelLimits,
} from './pi-history.js';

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
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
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

  override async compactSession(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const normalized = extractLegacyPiUuid(sessionId) ?? sessionId;
    const filePath = resolvePiJsonlPath(normalized, options?.file);
    if (!filePath) {
      throw new Error(`Pi session file not found for ${normalized}`);
    }
    return runPiRpcCompact({
      command: 'pi',
      args: ['--mode', 'rpc', '--session', filePath],
      cwd,
      instructions: options?.instructions,
      env: this.executableEnv ?? process.env,
    });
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

function enrichPiModels(session: EngineSession): void {
  for (const model of session.models) {
    const limits = resolvePiModelLimits(model.id);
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
