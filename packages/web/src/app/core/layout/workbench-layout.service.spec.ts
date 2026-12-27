import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';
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
});
