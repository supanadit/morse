import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import {
  DEFAULT_GIT_LOG_HEIGHT,
  DEFAULT_RIGHT_PANEL_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  WorkbenchLayoutService,
} from './workbench-layout.service';

describe('WorkbenchLayoutService', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({});
  });

  it('starts with default widths and toggles panels cleanly', () => {
    const layout = TestBed.inject(WorkbenchLayoutService);
    expect(layout.sidebarWidth()).toBe(DEFAULT_SIDEBAR_WIDTH);
    expect(layout.rightPanelWidth()).toBe(DEFAULT_RIGHT_PANEL_WIDTH);
    expect(layout.gitLogHeight()).toBe(DEFAULT_GIT_LOG_HEIGHT);

    layout.toggleRightPanel('git');
    expect(layout.gitPanelOpen()).toBe(true);
    expect(layout.filesPanelOpen()).toBe(false);

    layout.toggleRightPanel('files');
    expect(layout.filesPanelOpen()).toBe(true);
    expect(layout.gitPanelOpen()).toBe(false);
    expect(layout.usagePanelOpen()).toBe(false);

    layout.toggleRightPanel('usage');
    expect(layout.usagePanelOpen()).toBe(true);
    expect(layout.filesPanelOpen()).toBe(false);
    expect(layout.gitPanelOpen()).toBe(false);

    layout.closeRightPanel();
    expect(layout.rightPanel()).toBeNull();
  });

  it('clamps sidebar resize within min/max bounds and resets', () => {
    const layout = TestBed.inject(WorkbenchLayoutService);
    layout.startSidebarResize(100);
    layout.handlePointerMove(1000, 0);
    expect(layout.sidebarWidth()).toBe(MAX_SIDEBAR_WIDTH);
    layout.handlePointerMove(-500, 0);
    expect(layout.sidebarWidth()).toBe(MIN_SIDEBAR_WIDTH);
    layout.handlePointerUp();
    expect(layout.resizingSidebar()).toBe(false);

    layout.resetSidebarWidth();
    expect(layout.sidebarWidth()).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it('manages git drawer open, tab, and maximized state', () => {
    const layout = TestBed.inject(WorkbenchLayoutService);
    layout.openGitDrawerTab('worktrees');
    expect(layout.gitLogOpen()).toBe(true);
    expect(layout.gitDrawerTab()).toBe('worktrees');

    layout.toggleGitLogMaximized();
    expect(layout.gitLogMaximized()).toBe(true);

    layout.closeGitLog();
    expect(layout.gitLogOpen()).toBe(false);
    expect(layout.gitLogMaximized()).toBe(false);
  });

  it('never opens webview sidebar or rail drawers when hosted in VS Code with native sessions view', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: VsCodeBridgeService,
          useValue: {
            isVsCode: true,
            context: {
              host: 'vscode',
              surface: 'sidebar',
              sessionsView: 'native',
            },
          },
        },
      ],
    });
    const layout = TestBed.inject(WorkbenchLayoutService);

    expect(layout.sidebarOpen()).toBe(false);
    expect(layout.useSidebarDrawer()).toBe(false);
    expect(layout.useRightPanelDrawer()).toBe(true);

    layout.toggleSidebar();
    layout.selectRailView('prompts');
    layout.openRailView('prompts');
    layout.applyPersistedState({
      version: 1,
      openTabIds: [],
      activeTabId: null,
      draftTabs: {},
      promptTabs: {},
      fileTabs: [],
      activeRailView: 'prompts',
      sidebarOpen: true,
      sidebarWidth: 280,
      rightPanel: null,
      rightPanelWidth: 300,
      gitLogOpen: false,
      gitDrawerTab: 'log',
      gitLogHeight: 310,
      tabStates: {},
    });

    expect(layout.sidebarOpen()).toBe(false);
  });

  it('allows toggling the sessions drawer in VS Code drawer mode while keeping prompt rail native', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: VsCodeBridgeService,
          useValue: {
            isVsCode: true,
            context: {
              host: 'vscode',
              surface: 'sidebar',
              sessionsView: 'drawer',
            },
          },
        },
      ],
    });
    const layout = TestBed.inject(WorkbenchLayoutService);

    expect(layout.sidebarOpen()).toBe(false);
    expect(layout.useSidebarDrawer()).toBe(true);

    layout.toggleSidebar();
    expect(layout.sidebarOpen()).toBe(true);

    // Rail switching remains disabled in VS Code (Prompt Templates stay native).
    layout.selectRailView('prompts');
    expect(layout.activeRailView()).not.toBe('prompts');

    layout.toggleSidebar();
    expect(layout.sidebarOpen()).toBe(false);
  });

  it('allows docked right inspector in wide VS Code promptTab editor surfaces', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: VsCodeBridgeService,
          useValue: {
            isVsCode: true,
            context: {
              host: 'vscode',
              surface: 'promptTab',
              promptTarget: { kind: 'new' },
            },
          },
        },
      ],
    });
    const layout = TestBed.inject(WorkbenchLayoutService);
    layout.isCompactViewport.set(false);
    expect(layout.useRightPanelDrawer()).toBe(false);

    layout.isCompactViewport.set(true);
    expect(layout.useRightPanelDrawer()).toBe(true);
  });
});
