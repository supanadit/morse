/**
 * OpenCode agent overrides: the wire shapes the Engine > OpenCode Agents page
 * reads and writes. OpenCode merges `agent.<id>` blocks and `default_agent`
 * across its config chain (project over global); Morse edits one scope file
 * at a time and lets the server keep merging.
 */
import type { ConfigIssue } from './config.js';

/** One agent as the host reports it: the server record plus any file overrides. */
export interface AgentConfigInfo {
  id: string;
  name: string;
  description?: string;
  /** `primary` agents take new sessions; `subagent` ones only run as children. */
  mode: 'primary' | 'subagent';
  /** The model this agent runs, when the server reported one. */
  model?: { provider: string; id: string };
  /** Which scope file currently overrides this agent, if any. */
  overriddenIn?: 'global' | 'project';
}

/** What the `agentStatus` command answers for one engine. */
export interface AgentConfigStatus {
  engine: string;
  agents: AgentConfigInfo[];
  /** The resolved default agent: new sessions start here unless picked otherwise. */
  defaultAgent?: string;
  /** Which scope file sets the default, when one does. */
  defaultIn?: 'global' | 'project';
  /** A config file that must be fixed before the page can write to it. */
  issues: ConfigIssue[];
}

/** What `agentSave` takes: one agent's mode/model, or the default, in one scope. */
export interface AgentConfigSaveInput {
  agentId?: string;
  mode?: 'primary' | 'subagent';
  /** Omitted model leaves the key alone; `clearModel` removes it (back to inherit). */
  model?: { provider: string; id: string };
  clearModel?: boolean;
  /** When true, this agent also becomes `default_agent` in the same scope. */
  makeDefault?: boolean;
  scope?: 'global' | 'project';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads a status answer without trusting it: a malformed reply is `undefined`. */
export function asAgentConfigStatus(value: unknown): AgentConfigStatus | undefined {
  const data = record(value);
  if (data === undefined || typeof data['engine'] !== 'string' || !Array.isArray(data['agents'])) {
    return undefined;
  }
  const raw = Array.isArray(data['agents']) ? data['agents'] : [];
  const agents: AgentConfigInfo[] = [];
  for (const item of raw) {
    const one = record(item);
    if (one === undefined || typeof one['id'] !== 'string' || one['id'].length === 0) {
      continue;
    }
    const model = record(one['model']);
    agents.push({
      id: one['id'],
      name: typeof one['name'] === 'string' && one['name'].length > 0 ? one['name'] : one['id'],
      ...(typeof one['description'] === 'string' && one['description'].length > 0
        ? { description: one['description'] }
        : {}),
      mode: one['mode'] === 'subagent' ? 'subagent' : 'primary',
      ...(model !== undefined && typeof model['provider'] === 'string' && typeof model['id'] === 'string'
        ? { model: { provider: model['provider'], id: model['id'] } }
        : {}),
      ...(one['overriddenIn'] === 'project' || one['overriddenIn'] === 'global'
        ? { overriddenIn: one['overriddenIn'] }
        : {}),
    });
  }
  return {
    engine: data['engine'],
    agents,
    ...(typeof data['defaultAgent'] === 'string' && data['defaultAgent'].length > 0
      ? { defaultAgent: data['defaultAgent'] }
      : {}),
    ...(data['defaultIn'] === 'project' || data['defaultIn'] === 'global'
      ? { defaultIn: data['defaultIn'] }
      : {}),
    issues: Array.isArray(data['issues']) ? (data['issues'] as ConfigIssue[]) : [],
  };
}
