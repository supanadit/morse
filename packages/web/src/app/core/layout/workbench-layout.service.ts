import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { readStorage, readStorageNumber, writeStorage } from '@core/utils/storage';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import type { TabUiLayoutState, WorkbenchUiState } from '@morse/protocol';

export type LeftRailView = 'sessions' | 'prompts';
export type RightPanelMode = 'files' | 'git' | 'usage' | 'activity' | 'prompt' | null;
export type GitDrawerTab = 'log' | 'worktrees';

export const STORAGE_ACTIVE_RAIL_VIEW_KEY = 'morse.v2.activeRailView';
export const STORAGE_SIDEBAR_WIDTH_KEY = 'morse.v2.sidebarWidth';
export const DEFAULT_SIDEBAR_WIDTH = 256;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 480;

export const STORAGE_RIGHT_PANEL_KEY = 'morse.v2.rightPanel';
export const STORAGE_GIT_PANEL_OPEN_KEY = 'morse.v2.gitPanelOpen';
export const STORAGE_GIT_PANEL_WIDTH_KEY = 'morse.v2.gitPanelWidth';
export const DEFAULT_RIGHT_PANEL_WIDTH = 300;
export const MIN_RIGHT_PANEL_WIDTH = 240;
export const MAX_RIGHT_PANEL_WIDTH = 520;

export const STORAGE_GIT_LOG_OPEN_KEY = 'morse.v2.gitLogOpen';
export const STORAGE_GIT_LOG_HEIGHT_KEY = 'morse.v2.gitLogHeight';
export const STORAGE_GIT_DRAWER_TAB_KEY = 'morse.v2.gitDrawerTab';
export const DEFAULT_GIT_LOG_HEIGHT = 310;
export const MIN_GIT_LOG_HEIGHT = 170;
export const MAX_GIT_LOG_HEIGHT = 680;

export const STORAGE_TERMINAL_OPEN_KEY = 'morse.v2.terminalOpen';
export const STORAGE_TERMINAL_HEIGHT_KEY = 'morse.v2.terminalHeight';
export const DEFAULT_TERMINAL_HEIGHT = 300;
export const MIN_TERMINAL_HEIGHT = 170;
export const MAX_TERMINAL_HEIGHT = 680;

const COMPACT_VIEWPORT_MEDIA = '(max-width: 900px)';

/**
 * Signal-based store for workbench shell layout: responsive compact viewport,
 * sidebar/right-panel drawer state, bottom Git drawer state, drag-resizing,
 * and safe localStorage persistence.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchLayoutService {
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly destroyRef = inject(DestroyRef);

  private compactMediaQuery: MediaQueryList | null = null;
  private readonly onCompactMediaChange = (event: MediaQueryListEvent) => {
    const compact = event.matches;
    this.isCompactViewport.set(compact);
    if (compact) {
      this.sidebarOpen.set(false);
      this.rightPanel.set(null);
    }
  };

  readonly isCompactViewport = signal(
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(COMPACT_VIEWPORT_MEDIA).matches
      : false,
  );
  readonly allowVsCodeSessionDrawer = computed(() => {
    if (!this.vscode.isVsCode) return false;
    const ctx = this.vscode.hostContext
      ? this.vscode.hostContext()
      : this.vscode.context;
    return ctx.surface === 'sidebar' && ctx.sessionsView === 'drawer';
  });
  readonly useSidebarDrawer = computed(() =>
    this.vscode.isVsCode
      ? this.allowVsCodeSessionDrawer()
      : this.isCompactViewport(),
  );
  readonly useRightPanelDrawer = computed(() => {
    if (!this.vscode.isVsCode) return this.isCompactViewport();
    const ctx = this.vscode.hostContext
      ? this.vscode.hostContext()
      : this.vscode.context;
    return ctx.surface === 'sidebar' || this.isCompactViewport();
  });
  readonly rightPanelDrawerDragging = signal(false);

  readonly activeRailView = signal<LeftRailView>(readStoredRailView());
  readonly sidebarOpen = signal(
    !this.vscode.isVsCode && !this.isCompactViewport(),
  );
  readonly sidebarWidth = signal(
    readStorageNumber(
      STORAGE_SIDEBAR_WIDTH_KEY,
      DEFAULT_SIDEBAR_WIDTH,
      MIN_SIDEBAR_WIDTH,
      MAX_SIDEBAR_WIDTH,
    ),
  );
  readonly rightPanel = signal<RightPanelMode>(
    this.vscode.isVsCode || this.isCompactViewport()
      ? null
      : readStoredRightPanel(),
  );
  readonly gitPanelOpen = computed(() => this.rightPanel() === 'git');
  readonly filesPanelOpen = computed(() => this.rightPanel() === 'files');
  readonly usagePanelOpen = computed(() => this.rightPanel() === 'usage');
  readonly activityPanelOpen = computed(() => this.rightPanel() === 'activity');
  readonly promptInspectorOpen = computed(() => this.rightPanel() === 'prompt');
  readonly rightPanelWidth = signal(
    readStorageNumber(
      STORAGE_GIT_PANEL_WIDTH_KEY,
      DEFAULT_RIGHT_PANEL_WIDTH,
      MIN_RIGHT_PANEL_WIDTH,
      MAX_RIGHT_PANEL_WIDTH,
    ),
  );

  readonly gitLogOpen = signal(readStorage(STORAGE_GIT_LOG_OPEN_KEY) === 'true');
  readonly gitDrawerTab = signal<GitDrawerTab>(
    readStorage(STORAGE_GIT_DRAWER_TAB_KEY) === 'worktrees'
      ? 'worktrees'
      : 'log',
  );
  readonly gitLogHeight = signal(
    readStorageNumber(
      STORAGE_GIT_LOG_HEIGHT_KEY,
      DEFAULT_GIT_LOG_HEIGHT,
      MIN_GIT_LOG_HEIGHT,
      MAX_GIT_LOG_HEIGHT,
    ),
  );
  readonly gitLogMaximized = signal(false);

  readonly terminalOpen = signal(
    readStorage(STORAGE_TERMINAL_OPEN_KEY) === 'true',
  );
  readonly terminalHeight = signal(
    readStorageNumber(
      STORAGE_TERMINAL_HEIGHT_KEY,
      DEFAULT_TERMINAL_HEIGHT,
      MIN_TERMINAL_HEIGHT,
      MAX_TERMINAL_HEIGHT,
    ),
  );
  readonly terminalMaximized = signal(false);

  readonly resizingSidebar = signal(false);
  private sidebarResizeStartX = 0;
  private sidebarResizeStartWidth = DEFAULT_SIDEBAR_WIDTH;

  readonly resizingRightPanel = signal(false);
  private rightPanelResizeStartX = 0;
  private rightPanelResizeStartWidth = DEFAULT_RIGHT_PANEL_WIDTH;

  readonly resizingGitLog = signal(false);
  private gitLogResizeStartY = 0;
  private gitLogResizeStartHeight = DEFAULT_GIT_LOG_HEIGHT;

  readonly resizingTerminal = signal(false);
  private terminalResizeStartY = 0;
  private terminalResizeStartHeight = DEFAULT_TERMINAL_HEIGHT;

  constructor() {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function'
    ) {
      this.compactMediaQuery = window.matchMedia(COMPACT_VIEWPORT_MEDIA);
      this.isCompactViewport.set(this.compactMediaQuery.matches);
      if (this.compactMediaQuery.matches) {
        this.sidebarOpen.set(false);
        this.rightPanel.set(null);
      }
      this.compactMediaQuery.addEventListener(
        'change',
        this.onCompactMediaChange,
      );
      this.destroyRef.onDestroy(() => {
        this.compactMediaQuery?.removeEventListener(
          'change',
          this.onCompactMediaChange,
        );
        this.compactMediaQuery = null;
      });
    }
  }

  toggleSidebar(): void {
    if (this.vscode.isVsCode && !this.allowVsCodeSessionDrawer()) {
      return;
    }
    this.sidebarOpen.update((open) => {
      const next = !open;
      if (next && this.useRightPanelDrawer()) {
        this.rightPanel.set(null);
      }
      return next;
    });
  }

  /**
   * VS Code-style Activity Bar toggle: clicking the active view collapses the
   * sidebar; clicking a different view switches to it and opens the sidebar.
   */
  selectRailView(view: LeftRailView): void {
    if (this.vscode.isVsCode) {
      return;
    }
    if (this.sidebarOpen() && this.activeRailView() === view) {
      this.sidebarOpen.set(false);
      return;
    }
    this.openRailView(view);
  }

  openRailView(view: LeftRailView): void {
    if (this.vscode.isVsCode) {
      return;
    }
    this.activeRailView.set(view);
    writeStorage(STORAGE_ACTIVE_RAIL_VIEW_KEY, view);
    this.sidebarOpen.set(true);
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(null);
    }
  }

  captureTabLayout(): TabUiLayoutState {
    return {
      rightPanel: this.rightPanel(),
      gitLogOpen: this.gitLogOpen(),
      gitDrawerTab: this.gitDrawerTab(),
    };
  }

  applyTabLayout(state: TabUiLayoutState): void {
    if (state.rightPanel !== undefined && !this.useRightPanelDrawer()) {
      this.persistRightPanel(state.rightPanel);
    }
    if (state.gitDrawerTab === 'log' || state.gitDrawerTab === 'worktrees') {
      this.setGitDrawerTab(state.gitDrawerTab);
    }
    if (typeof state.gitLogOpen === 'boolean') {
      const nextGitLog = this.terminalOpen() ? false : state.gitLogOpen;
      this.gitLogOpen.set(nextGitLog);
      if (!nextGitLog) {
        this.gitLogMaximized.set(false);
      }
      writeStorage(STORAGE_GIT_LOG_OPEN_KEY, String(nextGitLog));
    }
  }

  applyPersistedState(state: WorkbenchUiState): void {
    if (state.activeRailView === 'sessions' || state.activeRailView === 'prompts') {
      this.activeRailView.set(state.activeRailView);
      writeStorage(STORAGE_ACTIVE_RAIL_VIEW_KEY, state.activeRailView);
    }
    if (typeof state.sidebarWidth === 'number') {
      const clamped = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(MIN_SIDEBAR_WIDTH, Math.round(state.sidebarWidth)),
      );
      this.setSidebarWidth(clamped);
    }
    if (typeof state.rightPanelWidth === 'number') {
      const clamped = Math.min(
        MAX_RIGHT_PANEL_WIDTH,
        Math.max(MIN_RIGHT_PANEL_WIDTH, Math.round(state.rightPanelWidth)),
      );
      this.setRightPanelWidth(clamped);
    }
    if (typeof state.gitLogHeight === 'number') {
      const clamped = Math.min(
        MAX_GIT_LOG_HEIGHT,
        Math.max(MIN_GIT_LOG_HEIGHT, Math.round(state.gitLogHeight)),
      );
      this.setGitLogHeight(clamped);
    }
    if (typeof state.terminalHeight === 'number') {
      const clamped = Math.min(
        MAX_TERMINAL_HEIGHT,
        Math.max(MIN_TERMINAL_HEIGHT, Math.round(state.terminalHeight)),
      );
      this.setTerminalHeight(clamped);
    }
    if (!this.vscode.isVsCode && !this.useSidebarDrawer()) {
      this.sidebarOpen.set(state.sidebarOpen);
    }
    if (!this.useRightPanelDrawer()) {
      this.persistRightPanel(state.rightPanel);
    }
    this.setGitDrawerTab(state.gitDrawerTab);
    if (typeof state.terminalOpen === 'boolean') {
      this.terminalOpen.set(state.terminalOpen);
      writeStorage(STORAGE_TERMINAL_OPEN_KEY, String(state.terminalOpen));
    }
    const nextGitLogOpen =
      state.terminalOpen === true ? false : state.gitLogOpen;
    this.gitLogOpen.set(nextGitLogOpen);
    writeStorage(STORAGE_GIT_LOG_OPEN_KEY, String(nextGitLogOpen));
  }

  closeSidebarDrawer(): void {
    if (this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
  }

  toggleRightPanel(
    target: 'files' | 'git' | 'usage' | 'activity' | 'prompt',
  ): RightPanelMode {
    const next: RightPanelMode = this.rightPanel() === target ? null : target;
    if (next && this.useSidebarDrawer()) {
      this.sidebarOpen.set(false);
    }
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(next);
    } else {
      this.persistRightPanel(next);
    }
    return next;
  }

  closeRightPanel(): void {
    this.rightPanelDrawerDragging.set(false);
    if (this.useRightPanelDrawer()) {
      this.rightPanel.set(null);
    } else {
      this.persistRightPanel(null);
    }
  }

  private persistRightPanel(panel: RightPanelMode): void {
    this.rightPanel.set(panel);
    writeStorage(STORAGE_RIGHT_PANEL_KEY, panel ?? 'none');
    writeStorage(STORAGE_GIT_PANEL_OPEN_KEY, panel === 'git' ? '1' : '0');
  }

  toggleGitLog(): void {
    const next = !this.gitLogOpen();
    this.gitLogOpen.set(next);
    if (next) {
      this.closeTerminal();
    } else {
      this.gitLogMaximized.set(false);
    }
    writeStorage(STORAGE_GIT_LOG_OPEN_KEY, String(next));
  }

  setGitDrawerTab(tab: GitDrawerTab): void {
    this.gitDrawerTab.set(tab);
    writeStorage(STORAGE_GIT_DRAWER_TAB_KEY, tab);
  }

  openGitDrawerTab(tab: GitDrawerTab): void {
    this.setGitDrawerTab(tab);
    if (!this.gitLogOpen()) {
      this.closeTerminal();
      this.gitLogOpen.set(true);
      writeStorage(STORAGE_GIT_LOG_OPEN_KEY, 'true');
    }
  }

  closeGitLog(): void {
    this.gitLogOpen.set(false);
    this.gitLogMaximized.set(false);
    writeStorage(STORAGE_GIT_LOG_OPEN_KEY, 'false');
  }

  toggleGitLogMaximized(): void {
    this.gitLogMaximized.update((v) => !v);
  }

  toggleTerminal(): boolean {
    const next = !this.terminalOpen();
    if (next) {
      this.openTerminal();
    } else {
      this.closeTerminal();
    }
    return next;
  }

  openTerminal(): void {
    if (this.gitLogOpen()) {
      this.closeGitLog();
    }
    this.terminalOpen.set(true);
    writeStorage(STORAGE_TERMINAL_OPEN_KEY, 'true');
  }

  closeTerminal(): void {
    this.terminalOpen.set(false);
    this.terminalMaximized.set(false);
    writeStorage(STORAGE_TERMINAL_OPEN_KEY, 'false');
  }

  toggleTerminalMaximized(): void {
    this.terminalMaximized.update((v) => !v);
  }

  startSidebarResize(clientX: number): void {
    this.resizingSidebar.set(true);
    this.sidebarResizeStartX = clientX;
    this.sidebarResizeStartWidth = this.sidebarWidth();
  }

  resetSidebarWidth(): void {
    this.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  }

  startRightPanelResize(clientX: number): void {
    this.resizingRightPanel.set(true);
    this.rightPanelResizeStartX = clientX;
    this.rightPanelResizeStartWidth = Math.min(
      this.rightPanelWidth(),
      this.maxRightPanelWidth(),
    );
  }

  resetRightPanelWidth(): void {
    this.setRightPanelWidth(DEFAULT_RIGHT_PANEL_WIDTH);
  }

  startGitLogResize(clientY: number): void {
    if (this.gitLogMaximized()) return;
    this.resizingGitLog.set(true);
    this.gitLogResizeStartY = clientY;
    this.gitLogResizeStartHeight = this.gitLogHeight();
  }

  resetGitLogHeight(): void {
    this.setGitLogHeight(DEFAULT_GIT_LOG_HEIGHT);
  }

  startTerminalResize(clientY: number): void {
    if (this.terminalMaximized()) return;
    this.resizingTerminal.set(true);
    this.terminalResizeStartY = clientY;
    this.terminalResizeStartHeight = this.terminalHeight();
  }

  resetTerminalHeight(): void {
    this.setTerminalHeight(DEFAULT_TERMINAL_HEIGHT);
  }

  handlePointerMove(clientX: number, clientY: number): void {
    if (this.resizingSidebar()) {
      const next = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.round(
            this.sidebarResizeStartWidth +
              (clientX - this.sidebarResizeStartX),
          ),
        ),
      );
      this.setSidebarWidth(next);
    }
    if (this.resizingRightPanel()) {
      const next = Math.min(
        this.maxRightPanelWidth(),
        Math.max(
          MIN_RIGHT_PANEL_WIDTH,
          Math.round(
            this.rightPanelResizeStartWidth -
              (clientX - this.rightPanelResizeStartX),
          ),
        ),
      );
      this.setRightPanelWidth(next);
    }
    if (this.resizingGitLog()) {
      const maxH = Math.min(
        MAX_GIT_LOG_HEIGHT,
        Math.max(260, Math.round(window.innerHeight * 0.72)),
      );
      const next = Math.min(
        maxH,
        Math.max(
          MIN_GIT_LOG_HEIGHT,
          Math.round(
            this.gitLogResizeStartHeight +
              (this.gitLogResizeStartY - clientY),
          ),
        ),
      );
      this.setGitLogHeight(next);
    }
    if (this.resizingTerminal()) {
      const maxH = Math.min(
        MAX_TERMINAL_HEIGHT,
        Math.max(260, Math.round(window.innerHeight * 0.72)),
      );
      const next = Math.min(
        maxH,
        Math.max(
          MIN_TERMINAL_HEIGHT,
          Math.round(
            this.terminalResizeStartHeight +
              (this.terminalResizeStartY - clientY),
          ),
        ),
      );
      this.setTerminalHeight(next);
    }
  }

  handlePointerUp(): void {
    if (this.resizingSidebar()) this.resizingSidebar.set(false);
    if (this.resizingRightPanel()) this.resizingRightPanel.set(false);
    if (this.resizingGitLog()) this.resizingGitLog.set(false);
    if (this.resizingTerminal()) this.resizingTerminal.set(false);
  }

  private setSidebarWidth(width: number): void {
    this.sidebarWidth.set(width);
    writeStorage(STORAGE_SIDEBAR_WIDTH_KEY, String(width));
  }

  private maxRightPanelWidth(): number {
    if (
      this.useRightPanelDrawer() &&
      typeof window !== 'undefined' &&
      window.innerWidth > 0
    ) {
      return Math.min(
        MAX_RIGHT_PANEL_WIDTH,
        Math.max(MIN_RIGHT_PANEL_WIDTH, Math.floor(window.innerWidth * 0.92)),
      );
    }
    return MAX_RIGHT_PANEL_WIDTH;
  }

  private setRightPanelWidth(width: number): void {
    this.rightPanelWidth.set(width);
    writeStorage(STORAGE_GIT_PANEL_WIDTH_KEY, String(width));
  }

  private setGitLogHeight(height: number): void {
    this.gitLogHeight.set(height);
    writeStorage(STORAGE_GIT_LOG_HEIGHT_KEY, String(height));
  }

  private setTerminalHeight(height: number): void {
    this.terminalHeight.set(height);
    writeStorage(STORAGE_TERMINAL_HEIGHT_KEY, String(height));
  }
}

function readStoredRailView(): LeftRailView {
  const raw = readStorage(STORAGE_ACTIVE_RAIL_VIEW_KEY);
  return raw === 'prompts' ? 'prompts' : 'sessions';
}

function readStoredRightPanel(): RightPanelMode {
  const raw = readStorage(STORAGE_RIGHT_PANEL_KEY);
  if (
    raw === 'files' ||
    raw === 'git' ||
    raw === 'usage' ||
    raw === 'activity' ||
    raw === 'prompt'
  ) {
    return raw;
  }
  if (raw === 'none' || raw === '') return null;
  return readStorage(STORAGE_GIT_PANEL_OPEN_KEY) === '1' ? 'git' : null;
}
