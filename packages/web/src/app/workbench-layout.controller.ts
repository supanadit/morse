import { Injectable, inject } from '@angular/core';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import {
  WorkbenchLayoutService,
  type GitDrawerTab,
} from '@core/layout/workbench-layout.service';
import { hasWorkspaceDragItem } from '@shared/domain/workspace-drag';
import type { PaneResizeDelta } from '@shared/directives/pane-resize.directive';
import { TerminalWorkbenchService } from '@features/terminal/services/terminal-workbench.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import { WorkbenchViewModelService } from './workbench-view-model.service';

/**
 * Shell layout controls: sidebar/right-panel toggles, git log + terminal
 * drawers, resize gestures, and drawer drag behavior.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchLayoutController {
  private readonly layout = inject(WorkbenchLayoutService);
  private readonly terminalWorkbench = inject(TerminalWorkbenchService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly viewModel = inject(WorkbenchViewModelService);
  private readonly vscode = inject(VsCodeBridgeService);

  private canUseWorkspacePanels(): boolean {
    return !this.vscode.isVsCode && this.viewModel.hasWorkspaceContext();
  }

  toggleUsagePanel(): void {
    this.layout.toggleRightPanel('usage');
  }

  toggleActivityPanel(): void {
    this.layout.toggleRightPanel('activity');
  }

  openActivityPanel(): void {
    if (this.layout.rightPanel() !== 'activity') {
      this.layout.toggleRightPanel('activity');
    }
  }

  toggleFilesPanel(): void {
    if (!this.canUseWorkspacePanels()) return;
    const next = this.layout.toggleRightPanel('files');
    const cwd = this.viewModel.activeWorkspaceCwd();
    if (next === 'files' && cwd) {
      void this.workspaceTabs.refreshFilesIndex(cwd);
    }
  }

  toggleGitPanel(): void {
    if (!this.canUseWorkspacePanels()) return;
    this.layout.toggleRightPanel('git');
  }

  closeRightPanel(): void {
    this.layout.closeRightPanel();
  }

  onRightPanelDragStart(event: DragEvent): void {
    if (!this.layout.useRightPanelDrawer()) return;
    if (!hasWorkspaceDragItem(event.dataTransfer)) return;
    this.layout.rightPanelDrawerDragging.set(true);
  }

  onRightPanelDragEnd(): void {
    if (!this.layout.rightPanelDrawerDragging()) return;
    this.layout.rightPanelDrawerDragging.set(false);
    this.layout.closeRightPanel();
  }

  closeSidebarDrawer(): void {
    this.layout.closeSidebarDrawer();
  }

  onSidebarResizeStart(event: PointerEvent): void {
    event.preventDefault();
    this.layout.startSidebarResize(event.clientX);
  }

  resetSidebarWidth(): void {
    this.layout.resetSidebarWidth();
  }

  onRightPanelResizeStart(event: PointerEvent): void {
    event.preventDefault();
    this.layout.startRightPanelResize(event.clientX);
  }

  resetRightPanelWidth(): void {
    this.layout.resetRightPanelWidth();
  }

  toggleGitLog(): void {
    if (!this.canUseWorkspacePanels()) return;
    this.layout.toggleGitLog();
  }

  setGitDrawerTab(tab: GitDrawerTab): void {
    this.layout.setGitDrawerTab(tab);
  }

  openGitDrawerTab(tab: GitDrawerTab): void {
    if (!this.canUseWorkspacePanels()) return;
    this.layout.openGitDrawerTab(tab);
  }

  closeGitLog(): void {
    this.layout.closeGitLog();
  }

  toggleGitLogMaximized(): void {
    this.layout.toggleGitLogMaximized();
  }

  onGitLogResizeStart(event: PointerEvent): void {
    if (this.layout.gitLogMaximized()) return;
    event.preventDefault();
    this.layout.startGitLogResize(event.clientY);
  }

  resetGitLogHeight(): void {
    this.layout.resetGitLogHeight();
  }

  toggleTerminal(): void {
    if (!this.canUseWorkspacePanels() || !this.terminalWorkbench.available()) {
      return;
    }
    const opened = this.layout.toggleTerminal();
    if (opened) {
      void this.terminalWorkbench.ensureAtLeastOne(
        this.viewModel.activeWorkspaceCwd(),
      );
    }
  }

  openNewTerminal(): void {
    if (!this.canUseWorkspacePanels() || !this.terminalWorkbench.available()) {
      return;
    }
    this.layout.openTerminal();
    void this.terminalWorkbench.createTerminal({
      cwd: this.viewModel.activeWorkspaceCwd(),
    });
  }

  closeTerminalDrawer(): void {
    this.layout.closeTerminal();
  }

  toggleTerminalMaximized(): void {
    this.layout.toggleTerminalMaximized();
  }

  onTerminalResizeStart(event: PointerEvent): void {
    if (this.layout.terminalMaximized()) return;
    event.preventDefault();
    this.layout.startTerminalResize(event.clientY);
  }

  resetTerminalHeight(): void {
    this.layout.resetTerminalHeight();
  }

  onSidebarResizeMove(delta: PaneResizeDelta): void {
    this.layout.handlePointerMove(delta.clientX, delta.clientY);
  }

  onSidebarResizeEnd(): void {
    this.layout.handlePointerUp();
  }
}
