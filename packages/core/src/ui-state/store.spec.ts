import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileUiStateStore } from './store.js';

describe('FileUiStateStore', () => {
  let rootDir: string;
  let filePath: string;
  let store: FileUiStateStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'morse-ui-state-'));
    filePath = join(rootDir, 'ui-state.json');
    store = new FileUiStateStore({ filePath });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('returns null when missing or corrupt', () => {
    expect(store.read()).toBeNull();
    writeFileSync(filePath, '{bad json', 'utf8');
    expect(store.read()).toBeNull();
  });

  it('persists tabs, unsaved prompt drafts, layout, and per-tab state atomically', () => {
    const saved = store.write({
      version: 1,
      openTabIds: ['s1', 'prompt:new', 's1'],
      activeTabId: 'prompt:new',
      draftTabs: {},
      promptTabs: {
        'prompt:new': {
          id: 'prompt:new',
          mode: 'edit',
          title: '● /test',
          tooltip: 'Create a new prompt template',
          isNew: true,
          draft: {
            mode: 'edit',
            editingScope: 'global',
            originalScope: null,
            source: 'morse',
            name: 'test',
            description: 'desc',
            argumentHint: '',
            body: 'Hello {{name}}',
            args: [],
            importSource: 'auto',
            importName: '',
            importRaw: '',
            testInlineArgs: '',
            testValues: { name: 'Morse' },
            dirty: true,
          },
        },
      },
      activeRailView: 'prompts',
      sidebarOpen: true,
      sidebarWidth: 280,
      rightPanel: 'git',
      rightPanelWidth: 320,
      gitLogOpen: true,
      gitDrawerTab: 'worktrees',
      gitLogHeight: 340,
      terminalOpen: true,
      terminalHeight: 320,
      activeTerminalId: 'term-1',
      fileTabs: [
        {
          id: 'mention:s1:packages/web/src/app/app.ts',
          sessionId: 's1',
          mention: true,
          cwd: '/repo',
          path: 'packages/web/src/app/app.ts',
          mode: 'unified',
        },
      ],
      tabStates: {
        s1: {
          rightPanel: 'files',
          gitLogOpen: true,
          gitDrawerTab: 'log',
          activeChipId: 'mention:s1:packages/web/src/app/app.ts',
        },
        'prompt:new': { rightPanel: null, gitLogOpen: false },
      },
    });

    expect(saved.updatedAt).toBeDefined();
    const readBack = store.read();
    expect(readBack?.openTabIds).toEqual(['s1', 'prompt:new']);
    expect(readBack?.activeTabId).toBe('prompt:new');
    expect(readBack?.activeRailView).toBe('prompts');
    expect(readBack?.promptTabs['prompt:new']?.draft.body).toBe('Hello {{name}}');
    expect(readBack?.fileTabs).toHaveLength(1);
    expect(readBack?.fileTabs?.[0]?.mode).toBe('unified');
    expect(readBack?.terminalOpen).toBe(true);
    expect(readBack?.terminalHeight).toBe(320);
    expect(readBack?.activeTerminalId).toBe('term-1');
    expect(readBack?.tabStates['s1']).toEqual({
      rightPanel: 'files',
      gitLogOpen: true,
      gitDrawerTab: 'log',
      activeChipId: 'mention:s1:packages/web/src/app/app.ts',
    });
  });
});
