/**
 * OpenCode agent overrides for the Engine > OpenCode Agents settings page.
 *
 * OpenCode merges `agent.<id>` blocks (`mode`, `model: "provider/id"`) and
 * `default_agent` across its config chain, project over global. This port
 * reads the merged view — the server's own agent list plus both scope files —
 * and writes one scope file at a time, letting the server keep merging.
 */
import type { ConfigMutation } from '@morse/protocol';
import { resolveEngineContext, type ConfigDocument } from '@morse/engine-config';

import {
  OpenCodeEngineDefinition,
  type OpenCodeEngineInstance,
} from '../engine/open-code-engine.js';
import type { OpenCodeApi } from '../internal/client.js';

interface ApiAgentRecord {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  mode?: unknown;
  model?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function agentModelOf(value: unknown): { provider: string; id: string } | undefined {
  const model = isRecord(value) ? value : undefined;
  if (
    model === undefined ||
    typeof model['providerID'] !== 'string' ||
    model['providerID'].length === 0 ||
    typeof model['id'] !== 'string' ||
    model['id'].length === 0
  ) {
    return undefined;
  }
  return { provider: model['providerID'], id: model['id'] };
}

/** The `agent` block of one scope file, when it overrides this agent. */
function overrideOf(root: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  const agents = isRecord(root['agent']) ? root['agent'] : undefined;
  if (agents === undefined) {
    return undefined;
  }
  const entry = agents[id];
  return isRecord(entry) ? entry : undefined;
}

function overrideModelOf(entry: Record<string, unknown>): { provider: string; id: string } | undefined {
  const model = entry['model'];
  if (typeof model !== 'string') {
    return agentModelOf(model);
  }
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) {
    return undefined;
  }
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

export class OpenCodeAgents {
  private readonly engine: OpenCodeEngineInstance;
  private readonly api?: OpenCodeApi;

  constructor(options: { env?: NodeJS.ProcessEnv; configDir?: string; api?: OpenCodeApi } = {}) {
    const context = resolveEngineContext({ ...(options.env === undefined ? {} : { env: options.env }) });
    this.engine = new OpenCodeEngineDefinition(
      options.configDir === undefined ? {} : { configDir: options.configDir },
    ).create(context) as OpenCodeEngineInstance;
    this.api = options.api;
  }

  private configs(cwd: string): { global: ConfigDocument; project: ConfigDocument | undefined } {
    const global = this.engine.file('config', 'global').read();
    let project: ConfigDocument | undefined;
    try {
      project = this.engine.file('config', 'project', cwd).read();
    } catch {
      project = undefined;
    }
    return { global, project };
  }

  /** The merged agent view: every server agent, with each scope file's overrides. */
  async status(input: unknown): Promise<unknown> {
    const args = isRecord(input) ? input : {};
    const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : '';
    const { global, project } = this.configs(cwd);
    const globalRoot = isRecord(global.value) ? global.value : {};
    const projectRoot = project !== undefined && isRecord(project.value) ? project.value : {};

    let server: ApiAgentRecord[] = [];
    if (this.api !== undefined) {
      try {
        const agents = await this.api.get<ApiAgentRecord[]>('/agent', {
          ...(cwd.length > 0 ? { 'location[directory]': cwd } : {}),
        });
        server = Array.isArray(agents) ? agents : [];
      } catch {
        server = [];
      }
    }

    const ids = new Set<string>();
    for (const agent of server) {
      if (typeof agent.id === 'string' && agent.id.length > 0) {
        ids.add(agent.id);
      }
    }
    for (const root of [globalRoot, projectRoot]) {
      const blocks = isRecord(root['agent']) ? root['agent'] : undefined;
      if (blocks !== undefined) {
        for (const id of Object.keys(blocks)) {
          ids.add(id);
        }
      }
    }

    const byId = new Map(server.flatMap((agent) => (typeof agent.id === 'string' ? [[agent.id, agent] as const] : [])));
    const agents = [...ids].sort().map((id) => {
      const record = byId.get(id);
      const globalEntry = overrideOf(globalRoot, id);
      const projectEntry = overrideOf(projectRoot, id);
      const winner = projectEntry ?? globalEntry;
      const mode =
        winner?.['mode'] === 'subagent' || (winner?.['mode'] !== 'primary' && record?.mode === 'subagent')
          ? 'subagent'
          : 'primary';
      const serverModel = agentModelOf(record?.model);
      const model = winner !== undefined ? (overrideModelOf(winner) ?? serverModel) : serverModel;
      return {
        id,
        name: typeof record?.name === 'string' && record.name.length > 0 ? record.name : id,
        ...(typeof record?.description === 'string' && record.description.length > 0
          ? { description: record.description }
          : {}),
        mode,
        ...(model === undefined ? {} : { model }),
        ...(winner === undefined ? {} : { overriddenIn: projectEntry !== undefined ? 'project' : 'global' as const }),
      };
    });

    const globalDefault = typeof globalRoot['default_agent'] === 'string' ? globalRoot['default_agent'] : undefined;
    const projectDefault = typeof projectRoot['default_agent'] === 'string' ? projectRoot['default_agent'] : undefined;
    return {
      engine: 'opencode',
      agents,
      ...(projectDefault !== undefined || globalDefault !== undefined
        ? { defaultAgent: projectDefault ?? globalDefault }
        : {}),
      ...(projectDefault !== undefined
        ? { defaultIn: 'project' as const }
        : globalDefault !== undefined
          ? { defaultIn: 'global' as const }
          : {}),
      issues: [...(global.issues ?? []), ...(project?.issues ?? [])],
    };
  }

  /**
   * Writes one agent's override (or the default) into one scope file. A save
   * that names an agent but carries no `mode`, no `model` and no `makeDefault`
   * removes that agent's block — back to the server's own record.
   */
  async save(input: unknown): Promise<unknown> {
    const args = isRecord(input) ? input : {};
    const scope = args['scope'] === 'project' ? 'project' : 'global';
    const cwd = typeof args['cwd'] === 'string' ? args['cwd'] : '';
    if (scope === 'project' && cwd.length === 0) {
      return { ok: false, message: 'A project override needs the project it belongs to.' };
    }
    const agentId = typeof args['agentId'] === 'string' ? args['agentId'].trim() : '';
    const mode = args['mode'] === 'primary' || args['mode'] === 'subagent' ? args['mode'] : undefined;
    const model = isRecord(args['model']) ? args['model'] : undefined;
    const clearModel = args['clearModel'] === true;
    const provider = typeof model?.['provider'] === 'string' ? model['provider'].trim() : '';
    const modelId = typeof model?.['id'] === 'string' ? model['id'].trim() : '';
    if (model !== undefined && (provider.length === 0 || modelId.length === 0)) {
      return { ok: false, message: 'A model override needs both a provider and a model id.' };
    }
    const makeDefault = args['makeDefault'] === true;
    if (agentId.length === 0 && !makeDefault) {
      return { ok: false, message: 'No agent named to save.' };
    }

    let file;
    try {
      file = this.engine.file('config', scope, scope === 'project' ? cwd : undefined);
    } catch (error: unknown) {
      return { ok: false, message: error instanceof Error ? error.message : 'This scope has no config file.' };
    }
    const document = file.read();
    const root = isRecord(document.value) ? { ...document.value } : {};
    const blocks: Record<string, unknown> = isRecord(root['agent']) ? { ...root['agent'] } : {};

    if (agentId.length > 0) {
      if (mode === undefined && model === undefined && !clearModel && !makeDefault) {
        delete blocks[agentId];
      } else {
        const kept: Record<string, unknown> = isRecord(blocks[agentId]) ? { ...(blocks[agentId] as Record<string, unknown>) } : {};
        if (mode !== undefined) {
          kept['mode'] = mode;
        }
        if (model !== undefined) {
          kept['model'] = `${provider}/${modelId}`;
        } else if (clearModel) {
          // Back to inherit: the agent runs whatever the server resolves
          // (its own record or the primary it was spawned from), not "no model".
          delete kept['model'];
        }
        if (Object.keys(kept).length === 0) {
          delete blocks[agentId];
        } else {
          blocks[agentId] = kept;
        }
      }
    }
    const next: Record<string, unknown> = { ...root, agent: blocks };
    if (makeDefault && agentId.length > 0) {
      next['default_agent'] = agentId;
    }
    const written = file.write(next) as ConfigMutation;
    return written.ok
      ? { ok: true, message: written.message ?? 'Saved the agent override.' }
      : { ok: false, message: written.message ?? 'Could not update the OpenCode config.', ...(written.issues ? { issues: written.issues } : {}) };
  }
}
