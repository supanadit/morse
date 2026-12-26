import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLI_ENGINES,
  DEFAULT_ENGINE_MANIFEST,
  createDefaultEngines,
} from './index.js';

describe('DEFAULT_ENGINE_MANIFEST contract', () => {
  it('registers unique engine ids matching createDefaultEngines and DEFAULT_CLI_ENGINES', () => {
    const manifestIds = DEFAULT_ENGINE_MANIFEST.map((entry) => entry.id);
    expect(new Set(manifestIds).size).toBe(manifestIds.length);
    expect(manifestIds.length).toBeGreaterThan(0);

    const registry = createDefaultEngines();
    expect(registry.list()).toEqual(manifestIds);
    expect(DEFAULT_CLI_ENGINES.map((engine) => engine.id)).toEqual(manifestIds);
  });

  it('ensures every registered engine has required metadata and consistent capabilities', () => {
    for (const entry of DEFAULT_ENGINE_MANIFEST) {
      const engine = entry.create();

      expect(engine.id).toBe(entry.id);
      expect(engine.name.trim().length).toBeGreaterThan(0);
      expect(engine.transport.trim().length).toBeGreaterThan(0);
      expect(engine.command.trim().length).toBeGreaterThan(0);

      if (engine.capabilities.quota === true) {
        expect(typeof engine.getQuota, `${entry.id}.getQuota`).toBe('function');
      }
      if (engine.capabilities.nativeCompact === true) {
        expect(typeof engine.compactSession, `${entry.id}.compactSession`).toBe(
          'function',
        );
      }
      if (engine.capabilities.messageEdit === true) {
        expect(typeof engine.revertSession, `${entry.id}.revertSession`).toBe(
          'function',
        );
      }
      if (engine.capabilities.tui === true) {
        expect(typeof engine.getTuiActions, `${entry.id}.getTuiActions`).toBe(
          'function',
        );
        expect(
          engine.getTuiActions!().length,
          `${entry.id}.getTuiActions() should not be empty`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
