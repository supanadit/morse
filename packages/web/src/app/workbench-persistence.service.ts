import { Injectable, inject } from '@angular/core';
import type { WorkbenchUiState } from '@morse/protocol';
import { WorkbenchLayoutService } from '@core/layout/workbench-layout.service';
import { WorkbenchUiStateService } from '@core/state/workbench-ui-state.service';
import { isMentionTabId } from '@shared/domain/workspace-paths';
import { PromptTabsService } from '@features/prompts/services/prompt-tabs.service';
import { SessionTabsService } from '@features/sessions/services/session-tabs.service';
import { TerminalWorkbenchService } from '@features/terminal/services/terminal-workbench.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';

/**
 * Single façade for workbench persistence: assembles the full UI-state snapshot
 * from layout, tab, prompt, workspace, terminal, and per-tab stores before
 * handing it to the server-backed UI state store.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchPersistenceService {
  private readonly layout = inject(WorkbenchLayoutService);
  private readonly uiState = inject(WorkbenchUiStateService);
  private readonly sessionTabs = inject(SessionTabsService);
  private readonly promptTabs = inject(PromptTabsService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly terminalWorkbench = inject(TerminalWorkbenchService);

  load(): Promise<WorkbenchUiState | null> {
    return this.uiState.load();
  }

  /**
   * Reads all persisted-state signals (so calling effects track them) and
   * schedules a debounced server save.
   */
  scheduleUiStateSave(): void {
    const openTabIds = this.sessionTabs
      .openTabIds()
      .filter((id) => !isMentionTabId(id));
    const snapshot: WorkbenchUiState = {
      version: 1,
      openTabIds,
      activeTabId: this.sessionTabs.activeTabId(),
      draftTabs: this.sessionTabs.draftTabs(),
      promptTabs: this.promptTabs.tabs(),
      fileTabs: this.workspaceTabs.serializeTabs(),
      activeRailView: this.layout.activeRailView(),
      sidebarOpen: this.layout.sidebarOpen(),
      sidebarWidth: this.layout.sidebarWidth(),
      rightPanel: this.layout.rightPanel(),
      rightPanelWidth: this.layout.rightPanelWidth(),
      gitLogOpen: this.layout.gitLogOpen(),
      gitDrawerTab: this.layout.gitDrawerTab(),
      gitLogHeight: this.layout.gitLogHeight(),
      terminalOpen: this.layout.terminalOpen(),
      terminalHeight: this.layout.terminalHeight(),
      activeTerminalId: this.terminalWorkbench.activeTerminalId(),
      tabStates: this.uiState.tabStates(),
    };
    this.uiState.scheduleSave(snapshot);
  }
}
