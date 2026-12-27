import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FilePromptTemplateStore,
  InvalidPromptTemplateError,
} from './store.js';

describe('FilePromptTemplateStore', () => {
  let rootDir: string;
  let globalDir: string;
  let projectDir: string;
  let store: FilePromptTemplateStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'morse-prompts-'));
    globalDir = join(rootDir, 'global-prompts');
    projectDir = join(rootDir, 'project');
    store = new FilePromptTemplateStore({ globalDir });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('saves, lists, renames, and deletes global and project templates', () => {
    const savedGlobal = store.save({
      name: 'review',
      scope: 'global',
      description: 'Global review',
      args: [
        { name: 'target', label: 'Target', required: true },
        {
          name: 'focus',
          label: 'Focus',
          defaultValue: 'correctness',
          required: false,
        },
      ],
      body: 'Review {{target}} focusing on {{focus}}.',
    });
    expect(savedGlobal.id).toBe('global:review');
    expect(savedGlobal.argumentHint).toBe('<Target> [Focus]');

    const savedNested = store.save({
      name: 'team/handoff',
      scope: 'project',
      cwd: projectDir,
      description: 'Team handoff',
      args: [{ name: 'notes', label: 'Notes', required: false, variadic: true }],
      body: 'Handoff notes: {{notes}}',
    });
    expect(savedNested.name).toBe('team/handoff');
    expect(savedNested.scope).toBe('project');

    const all = store.list(projectDir);
    expect(all.map((t) => t.id)).toEqual([
      'project:team/handoff',
      'global:review',
    ]);

    // Rename global template
    const renamed = store.save({
      name: 'code-review',
      previousName: 'review',
      scope: 'global',
      description: 'Renamed review',
      args: savedGlobal.args,
      body: savedGlobal.body,
    });
    expect(renamed.name).toBe('code-review');
    expect(store.list().map((t) => t.name)).toEqual(['code-review']);

    // Delete nested project template
    expect(
      store.delete({ name: 'team/handoff', scope: 'project', cwd: projectDir }),
    ).toBe(true);
    expect(
      store.delete({ name: 'team/handoff', scope: 'project', cwd: projectDir }),
    ).toBe(false);
    expect(store.list(projectDir).map((t) => t.name)).toEqual(['code-review']);
  });

  it('rejects invalid template names and path traversal attempts', () => {
    expect(() =>
      store.save({
        name: '../escape',
        scope: 'global',
        args: [],
        body: 'bad',
      }),
    ).toThrow(InvalidPromptTemplateError);

    expect(() =>
      store.save({
        name: 'has space',
        scope: 'global',
        args: [],
        body: 'bad',
      }),
    ).toThrow(InvalidPromptTemplateError);

    expect(() =>
      store.save({
        name: 'proj-only',
        scope: 'project',
        args: [],
        body: 'missing cwd',
      }),
    ).toThrow(InvalidPromptTemplateError);
  });
});
