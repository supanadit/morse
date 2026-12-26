import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineModelOption,
  EngineSessionHistory,
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import {
  EngineNative,
  resolveHomeDir,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  type EngineConfigLocations,
  type EngineModelMetadata,
  type EngineNativeContext,
  type EngineSessionLineage,
} from '../adapter.js';
import {
  listOpenCodeConfigModels,
  listOpenCodeSessions,
  readOpenCodeSessionHistory,
  readOpenCodeSessionLineage,
  resolveOpenCodeModelLimits,
} from './history.js';
import { fetchOpenCodeQuota } from './quota.js';

export class OpenCodeNative extends EngineNative {
  readonly engineId = 'opencode';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const home = resolveHomeDir(env);
    return {
      configDirs: [
        join(resolveXdgConfigHome(env), 'opencode'),
        join(home, '.opencode'),
      ],
      dataDirs: [join(resolveXdgDataHome(env), 'opencode')],
    };
  }

  override resolveModelMetadata(
    modelId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): EngineModelMetadata | undefined {
    return resolveOpenCodeModelLimits(modelId, env);
  }

  override listModels(env?: NodeJS.ProcessEnv): EngineModelOption[] {
    return listOpenCodeConfigModels(env);
  }

  override async listSessions(
    options?: EngineSessionListOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionSummary[] | undefined> {
    return listOpenCodeSessions(options, env);
  }

  override async readHistory(
    sessionId: string,
    _options?: unknown,
    env?: NodeJS.ProcessEnv,
  ): Promise<EngineSessionHistory | undefined> {
    return readOpenCodeSessionHistory(sessionId, env);
  }

  override async readSessionLineage(
    env?: NodeJS.ProcessEnv,
  ): Promise<ReadonlyMap<string, EngineSessionLineage>> {
    return readOpenCodeSessionLineage(env);
  }

  override async getQuota(
    context: EngineNativeContext,
  ): Promise<EngineQuota | undefined> {
    return fetchOpenCodeQuota({
      command: context.command,
      env: context.env,
    });
  }

  override async compactSession(
    context: EngineNativeContext,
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
    const stdout = await runOpenCodeApi(
      context,
      ['api', 'POST', `/api/session/${encoded}/summarize`, '-d', dataArg],
      cwd,
    );
    const summary = stdout.trim();
    return summary ? { summary } : {};
  }

  override async revertSession(
    context: EngineNativeContext,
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

    await runOpenCodeApi(
      context,
      ['api', 'POST', `/api/session/${encoded}/revert/stage`, '-d', dataArg],
      cwd,
    );
    try {
      await runOpenCodeApi(
        context,
        ['api', 'POST', `/api/session/${encoded}/revert/commit`],
        cwd,
      );
    } catch (error) {
      await runOpenCodeApi(
        context,
        ['api', 'DELETE', `/api/session/${encoded}/revert`],
        cwd,
      ).catch(() => {});
      throw error;
    }
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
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
}

function runOpenCodeApi(
  context: EngineNativeContext,
  args: string[],
  cwd: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(context.command, args, {
      cwd,
      env: context.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(process.platform === 'win32'
        ? { shell: true, windowsHide: true }
        : {}),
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
          detail ||
            `opencode ${args.join(' ')} exited with code ${code ?? 'null'}`,
        ),
      );
    });
  });
}

export {
  listOpenCodeConfigModels,
  listOpenCodeSessions,
  listOpenCodeSessionsFromDb,
  readOpenCodeSessionHistory,
  readOpenCodeSessionHistoryFromDb,
  readOpenCodeSessionLineage,
  readOpenCodeSessionLineageFromDb,
  resolveOpenCodeModelLimits,
} from './history.js';
export {
  fetchOpenCodeQuota,
  parseOpenCodeUsagePayload,
  type FetchOpenCodeQuotaOptions,
  type OpenCodeQuotaExec,
  type OpenCodeQuotaFetch,
} from './quota.js';
