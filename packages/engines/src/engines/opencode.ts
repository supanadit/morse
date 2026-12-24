import { spawn } from 'node:child_process';
import type {
  EngineCapabilities,
  EngineCompactOptions,
  EngineCompactResult,
  EngineSession,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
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
    tui: true,
    nativeCompact: true,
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

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'stats',
        label: 'OpenCode usage stats',
        description: 'Show shareable usage statistics in terminal modal',
        slashCommand: 'stats',
        command,
        args: ['stats'],
      },
      {
        id: 'interactive',
        label: 'OpenCode TUI',
        description: 'Open interactive OpenCode CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'OpenCode auth',
        description: 'Manage integrations and credentials',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'OpenCode MCP',
        description: 'Manage MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }

  override async compactSession(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    const encoded = encodeURIComponent(sessionId);
    const payload: Record<string, string> = {};
    if (options?.modelId && options.modelId.includes('/')) {
      const slash = options.modelId.indexOf('/');
      payload['providerID'] = options.modelId.slice(0, slash);
      payload['modelID'] = options.modelId.slice(slash + 1);
    }
    const body = JSON.stringify(payload);
    const dataArg =
      process.platform === 'win32'
        ? `"${body.replace(/"/g, '\\"')}"`
        : body;
    const stdout = await this.runOpenCodeApi(
      ['api', 'POST', `/api/session/${encoded}/summarize`, '-d', dataArg],
      cwd,
    );
    const summary = stdout.trim();
    return summary ? { summary } : {};
  }

  override async revertSession(
    sessionId: string,
    messageId: string,
    cwd: string,
  ): Promise<void> {
    const encoded = encodeURIComponent(sessionId);
    const body = JSON.stringify({ messageID: messageId });
    const dataArg =
      process.platform === 'win32'
        ? `"${body.replace(/"/g, '\\"')}"`
        : body;

    await this.runOpenCodeApi(
      ['api', 'POST', `/api/session/${encoded}/revert/stage`, '-d', dataArg],
      cwd,
    );
    try {
      await this.runOpenCodeApi(
        ['api', 'POST', `/api/session/${encoded}/revert/commit`],
        cwd,
      );
    } catch (error) {
      await this.runOpenCodeApi(
        ['api', 'DELETE', `/api/session/${encoded}/revert`],
        cwd,
      ).catch(() => {});
      throw error;
    }
  }

  private runOpenCodeApi(args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.executableCommand, args, {
        cwd,
        env: this.executableEnv ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? { shell: true, windowsHide: true } : {}),
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code === 0) {
          resolve(stdout);
          return;
        }
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(' — ');
        reject(
          new Error(
            detail || `opencode ${args.join(' ')} exited with code ${code ?? 'null'}`,
          ),
        );
      });
    });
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
