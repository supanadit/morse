import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OpenCodeApi } from '../internal/client.js';

import { OpenCodeAgents } from './open-code-agents.js';

function apiStub(agents: unknown[]): OpenCodeApi {
  return { get: (async () => agents) as OpenCodeApi['get'] } as OpenCodeApi;
}

function setup(agents: unknown[] = [], env: NodeJS.ProcessEnv = {}) {
  const base = mkdtempSync(join(tmpdir(), 'oc-agents-'));
  const configHome = join(base, 'config');
  const dataHome = join(base, 'data');
  return {
    configPath: join(configHome, 'opencode', 'opencode.json'),
    agents: new OpenCodeAgents({
      env: { ...process.env, ...env, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome },
      api: apiStub(agents),
    }),
  };
}

const SERVER = [
  {
    id: 'build',
    name: 'Build',
    mode: 'primary',
    model: { id: 'flash', providerID: 'acme' },
  },
  { id: 'explore', name: 'Explore', mode: 'subagent' },
];

describe('OpenCodeAgents', () => {
  it('merges the server agents with the global default', async () => {
    const { agents } = setup(SERVER);
    const status = (await agents.status({})) as {
      agents: { id: string; mode: string; model?: { provider: string; id: string } }[];
      defaultAgent?: string;
    };
    expect(status.agents.map((one) => one.id).sort()).toEqual(['build', 'explore']);
    expect(status.agents.find((one) => one.id === 'build')).toMatchObject({
      mode: 'primary',
      model: { provider: 'acme', id: 'flash' },
    });
    // Without a configured default_agent the server reports no winner here;
    // Morse resolves the picker's fallback from the mode order instead.
    expect(status.defaultAgent).toBeUndefined();
  });

  it('writes mode, model and default into the global file', async () => {
    const { agents, configPath } = setup(SERVER);
    const saved = (await agents.save({
      scope: 'global',
      agentId: 'explore',
      mode: 'primary',
      model: { provider: 'acme', id: 'pro' },
      makeDefault: true,
    })) as { ok: boolean };
    expect(saved.ok).toBe(true);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(config.agent.explore).toEqual({ mode: 'primary', model: 'acme/pro' });
    expect(config.default_agent).toBe('explore');

    const status = (await agents.status({})) as {
      agents: { id: string; mode: string; overriddenIn?: string }[];
      defaultAgent?: string;
      defaultIn?: string;
    };
    expect(status.defaultAgent).toBe('explore');
    expect(status.defaultIn).toBe('global');
    expect(status.agents.find((one) => one.id === 'explore')).toMatchObject({
      mode: 'primary',
      overriddenIn: 'global',
    });
  });

  it('clears just the model back to inherit without dropping the mode', async () => {
    const { agents, configPath } = setup(SERVER);
    await agents.save({
      scope: 'global',
      agentId: 'explore',
      mode: 'subagent',
      model: { provider: 'acme', id: 'pro' },
    });
    const cleared = (await agents.save({ scope: 'global', agentId: 'explore', clearModel: true })) as { ok: boolean };
    expect(cleared.ok).toBe(true);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(config.agent.explore).toEqual({ mode: 'subagent' });
    const status = (await agents.status({})) as {
      agents: { id: string; model?: { provider: string; id: string } }[];
    };
    expect(status.agents.find((one) => one.id === 'explore')?.model).toBeUndefined();
  });

  it('removes the block when a save names nothing to keep', async () => {
    const { agents, configPath } = setup(SERVER);
    await agents.save({ scope: 'global', agentId: 'explore', mode: 'subagent' });
    const reset = (await agents.save({ scope: 'global', agentId: 'explore' })) as { ok: boolean };
    expect(reset.ok).toBe(true);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(config.agent?.explore).toBeUndefined();
  });

  it('needs a project directory for the project scope', async () => {
    const { agents } = setup(SERVER);
    const result = (await agents.save({ scope: 'project', agentId: 'build' })) as { ok: boolean; message?: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/project/);
  });
});
