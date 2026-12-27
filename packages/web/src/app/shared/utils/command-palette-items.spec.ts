import { describe, expect, it, vi } from 'vitest';
import { buildPaletteItems } from './command-palette-items';

describe('buildPaletteItems', () => {
  it('builds workspace, session, project, and composer control palette entries', () => {
    const openWorkspaceFile = vi.fn();
    const selectModel = vi.fn();
    const toggleUsagePanel = vi.fn();
    const items = buildPaletteItems({
      shortcutAvailability: new Map(),
      runShortcut: vi.fn(),
      tuiActions: [],
      openTuiAction: vi.fn(),
      isEmbeddedTab: false,
      sidebarOpen: true,
      toggleSidebar: vi.fn(),
      showWebChrome: true,
      hasWorkspaceContext: true,
      usagePanelOpen: false,
      toggleUsagePanel,
      filesPanelOpen: false,
      toggleFilesPanel: vi.fn(),
      gitPanelOpen: false,
      toggleGitPanel: vi.fn(),
      gitLogOpen: false,
      toggleGitLog: vi.fn(),
      openGitWorktrees: vi.fn(),
      terminalAvailable: true,
      terminalOpen: false,
      toggleTerminal: vi.fn(),
      newTerminal: vi.fn(),
      openPromptManager: vi.fn(),
      reconciling: false,
      reconcileSessions: vi.fn(),
      notificationsEnabled: true,
      toggleNotifications: vi.fn(),
      canEnableBrowserNotifications: false,
      requestBrowserNotifications: vi.fn(),
      sendTestNotification: vi.fn(),
      activeWorkspaceCwd: '/repo',
      workspaceFiles: ['src/app.ts'],
      openWorkspaceFile,
      activeTabId: 's1',
      openTabs: [],
      selectTab: vi.fn(),
      engines: [{ id: 'claude', name: 'Claude' }],
      currentSessionId: 's1',
      sessions: [
        {
          id: 's1',
          engineId: 'claude',
          cwd: '/repo',
          title: 'Main',
          createdAt: '',
          updatedAt: '',
          messageCount: 1,
          streaming: false,
        },
      ],
      selectSession: vi.fn(),
      projects: [{ name: 'repo', path: '/repo', sessionCount: 1 }],
      newSessionInProject: vi.fn(),
      controlsReady: true,
      models: [{ id: 'm1', label: 'Model One', contextWindow: 200000 }],
      selectedModel: 'm1',
      selectModel,
      modes: [{ id: 'build', label: 'Build' }],
      selectedMode: 'build',
      selectMode: vi.fn(),
      thinkingLevels: [{ id: 'high', label: 'High' }],
      selectedThinking: 'high',
      selectThinking: vi.fn(),
    });

    const usageItem = items.find((i) => i.id === 'command:usage.toggle');
    expect(usageItem?.label).toBe('Show Usage sidebar');
    usageItem?.run();
    expect(toggleUsagePanel).toHaveBeenCalledTimes(1);

    const fileItem = items.find((i) => i.id === 'file:src/app.ts');
    expect(fileItem).toBeDefined();
    fileItem?.run();
    expect(openWorkspaceFile).toHaveBeenCalledWith('/repo', 'src/app.ts');

    const modelItem = items.find((i) => i.id === 'model:m1');
    expect(modelItem?.active).toBe(true);
    expect(modelItem?.description).toBe('context 200k');
    modelItem?.run();
    expect(selectModel).toHaveBeenCalledWith('m1');

    const promptMgrItem = items.find((i) => i.id === 'command:prompts.manage');
    expect(promptMgrItem?.label).toBe('Manage prompt templates');

    const newTermItem = items.find((i) => i.id === 'command:terminal.new');
    expect(newTermItem?.label).toBe('New Terminal');
  });
});
