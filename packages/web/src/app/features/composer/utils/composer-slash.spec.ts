import { describe, expect, it } from 'vitest';
import {
  highlightSlashMatch,
  parseSlashSubmit,
  resolveBuiltinSlashCommand,
} from './composer-slash';

describe('composer-slash', () => {
  it('parses built-in, prompt template, and TUI slash submissions', () => {
    expect(parseSlashSubmit('/model opus', [])).toEqual({
      name: 'model',
      arg: 'opus',
      tuiAction: undefined,
      template: undefined,
      isBuiltin: true,
    });
    const nestedTemplate = {
      id: 'project:team/review',
      name: 'team/review',
      args: [{ name: 'target', label: 'Target', required: true }],
      body: 'Review {{target}}',
      source: 'morse' as const,
      scope: 'project' as const,
      editable: true,
    };
    expect(
      parseSlashSubmit('/team/review src/auth.ts', [], [nestedTemplate]),
    ).toEqual({
      name: 'team/review',
      arg: 'src/auth.ts',
      tuiAction: undefined,
      template: nestedTemplate,
      isBuiltin: false,
    });
    expect(parseSlashSubmit('/prompts', [])).toEqual({
      name: 'prompts',
      arg: undefined,
      tuiAction: undefined,
      template: undefined,
      isBuiltin: true,
    });
    expect(parseSlashSubmit('/unknown', [])).toBeNull();
    expect(parseSlashSubmit('hello /model', [])).toBeNull();
  });

  it('resolves prompts built-in command', () => {
    expect(
      resolveBuiltinSlashCommand('prompts', undefined, {
        engines: [],
        models: [],
        thinkingLevels: [],
      }),
    ).toEqual({ type: 'openPrompts' });
  });

  it('resolves model, switch, thinking, and notice fallbacks', () => {
    const ctx = {
      engines: [{ id: 'claude', name: 'Claude', available: true }],
      models: [{ id: 'opus-4', label: 'Opus 4' }],
      thinkingLevels: [{ id: 'high', label: 'High' }],
    };

    expect(resolveBuiltinSlashCommand('switch', 'cla', ctx)).toEqual({
      type: 'switchEngine',
      engineId: 'claude',
    });
    expect(resolveBuiltinSlashCommand('model', 'opus', ctx)).toEqual({
      type: 'setModel',
      modelId: 'opus-4',
      notice: 'Switched model to Opus 4.',
    });
    expect(resolveBuiltinSlashCommand('thinking', 'low', ctx)).toEqual({
      type: 'notice',
      notice: '"low" is not valid. Available: High.',
    });
  });

  it('highlights case-insensitive substring matches', () => {
    expect(highlightSlashMatch('Compact context', 'act')).toEqual([
      { text: 'Comp', match: false },
      { text: 'act', match: true },
      { text: ' context', match: false },
    ]);
    expect(highlightSlashMatch('Keys', '')).toEqual([
      { text: 'Keys', match: false },
    ]);
  });
});
