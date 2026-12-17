import { CodexSessionCatalog } from './catalog.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  SessionEngine,
  THINKING_LEVELS,
  type AgentGatewayFactory,
  type WorkspaceRef,
  type ModelRef,
  type ThinkingLevel,
} from '@morse/agent';
import { type MorseLogger, AgentProtocolError } from '@morse/system';
import { CodexRpc, object, type Payload } from './rpc.js';
import { CodexAgent } from './agent.js';

export interface CodexModel extends ModelRef {
  levels: ThinkingLevel[];
  defaultLevel: ThinkingLevel;
  isDefault: boolean;
}
function model(value: unknown): CodexModel {
  const row = object(value);
  const id = row.model;
  if (typeof id !== 'string') throw new AgentProtocolError('Invalid model');
  const efforts = Array.isArray(row.supportedReasoningEfforts)
    ? row.supportedReasoningEfforts.map((item) => object(item).reasoningEffort)
    : [];
  const levels = THINKING_LEVELS.filter((level) => efforts.includes(level));
  return {
    provider: 'codex',
    id,
    name: String(row.displayName ?? id),
    levels,
    defaultLevel:
      levels.find((level) => level === row.defaultReasoningEffort) ?? levels[0] ?? 'off',
    isDefault: row.isDefault === true,
  };
}

export class CodexEngine extends SessionEngine {
  readonly kind = 'codex';
  readonly rpc: CodexRpc;
  readonly factory: AgentGatewayFactory & Required<Pick<AgentGatewayFactory, 'probeDefaults'>> = {
    create: async ({ workspace, sessionId }) => {
      const models = await this.models();
      const result = await this.rpc.call(sessionId ? 'thread/resume' : 'thread/start', {
        cwd: workspace.cwd,
        threadId: sessionId,
      });
      const id = object(result.thread).id;
      if (typeof id !== 'string' || (sessionId && sessionId !== id))
        throw new AgentProtocolError('Invalid thread identity');
      return this.gateway(workspace, models, id, result);
    },
    probeDefaults: async ({ workspace, model }) =>
      this.gateway(workspace, await this.models(), undefined, { model: model?.id }),
  };
  constructor(
    options: (
      { bin: string; env?: NodeJS.ProcessEnv } | { launch: () => ChildProcessWithoutNullStreams }
    ) & { logger?: MorseLogger | undefined },
  ) {
    super();
    this.rpc = new CodexRpc(
      'launch' in options
        ? options.launch
        : () =>
            spawn(options.bin, ['app-server'], {
              env: Object.fromEntries(
                Object.entries(options.env ?? process.env).filter(
                  ([name]) => !name.toUpperCase().startsWith('MORSE_'),
                ),
              ),
              windowsHide: true,
            }),
      undefined,
      options.logger,
    );
    this.catalog = new CodexSessionCatalog(this.rpc);
  }
  readonly catalog: CodexSessionCatalog;
  override scan() {
    return this.catalog.scan();
  }
  private gateway(
    workspace: WorkspaceRef,
    models: CodexModel[],
    id?: string,
    result: Payload = {},
  ) {
    const selected =
      models.find((m) => m.id === result.model) ??
      (typeof result.model === 'string'
        ? model({ model: result.model })
        : (models.find((m) => m.isDefault) ?? models[0]));
    const turns = result.thread && object(result.thread).turns;
    return new CodexAgent(
      this.rpc,
      {
        workspace,
        sessionId: id,
        model: selected,
        thinkingLevel:
          selected?.levels.find((l) => l === result.reasoningEffort) ??
          selected?.defaultLevel ??
          'off',
        availableThinkingLevels: selected?.levels ?? [],
        availableModels: models,
        availableCommands: [],
        streaming: false,
        branchSupport: { beforeEntry: this.rpc.supportsFork, atTip: this.rpc.supportsFork },
      },
      !id || (Array.isArray(turns) && turns.length === 0),
    );
  }
  private async models() {
    const models: CodexModel[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.rpc.call('model/list', { cursor });
      if (!Array.isArray(page.data)) throw new AgentProtocolError('Missing models');
      models.push(...page.data.map(model));
      cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
      if (cursor && seen.has(cursor)) throw new AgentProtocolError('Repeated catalog cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return models;
  }
  override dispose() {
    return this.rpc.dispose();
  }
}
