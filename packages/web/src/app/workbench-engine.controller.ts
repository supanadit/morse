import { Injectable, inject } from '@angular/core';
import type {
  EngineInfo,
  EngineTuiAction,
  SwitchEngineContextMode,
} from '@morse/protocol';
import { TerminalApiService } from '@core/api/terminal-api.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import { EngineCatalogService } from '@features/sessions/services/engine-catalog.service';
import {
  DRAFT_TAB_PREFIX,
  SessionTabsService,
} from '@features/sessions/services/session-tabs.service';
import {
  PENDING_SESSION_PREFIX,
  SessionStore,
} from '@features/sessions/services/session.store';
import { SwitchEngineFlowService } from '@features/sessions/services/switch-engine-flow.service';
import { WorkbenchOverlayService } from './workbench-overlay.service';

/**
 * Coordinates engine/model/mode/thinking selection, the mid-session switch
 * engine flow, quota lookups, and engine TUI action launches.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchEngineController {
  private readonly sessionStore = inject(SessionStore);
  private readonly engineCatalog = inject(EngineCatalogService);
  private readonly composerState = inject(ComposerStateService);
  private readonly sessionTabs = inject(SessionTabsService);
  private readonly switchEngineFlow = inject(SwitchEngineFlowService);
  private readonly terminalApi = inject(TerminalApiService);
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly overlays = inject(WorkbenchOverlayService);

  onSelectEngine(engineId: string): void {
    const active = this.sessionStore.activeSession();
    if (
      active &&
      !active.id.startsWith(DRAFT_TAB_PREFIX) &&
      !active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      if (engineId === active.engineId) {
        return;
      }
      this.openSwitchEngineModal(engineId);
      return;
    }

    this.engineCatalog.selectedEngineId.set(engineId);
    this.sessionStore.selectedMode.set(undefined);
    this.sessionStore.selectedThinking.set(undefined);
    this.sessionStore.errorMessage.set(null);
    const activeTab = this.sessionTabs.activeTabId();
    if (activeTab?.startsWith(DRAFT_TAB_PREFIX)) {
      const current = this.sessionTabs.draftTabs();
      this.sessionTabs.setDraftTabs({
        ...current,
        [activeTab]: { ...current[activeTab], engineId },
      });
      this.composerState.replaceControls(activeTab, { engineId });
    } else if (!this.sessionStore.activeSession()) {
      this.composerState.replaceControls(undefined, { engineId });
    }
    void this.sessionStore.loadEngineModels(engineId);
  }

  onSwitchEngineRequest(targetEngineId?: string): void {
    const active = this.sessionStore.activeSession();
    if (
      !active ||
      active.id.startsWith(DRAFT_TAB_PREFIX) ||
      active.id.startsWith(PENDING_SESSION_PREFIX)
    ) {
      if (targetEngineId) {
        this.onSelectEngine(targetEngineId);
        return;
      }
      this.sessionStore.errorMessage.set(
        'Start a conversation first, or use the engine dropdown in the composer.',
      );
      return;
    }

    const available = this.engineCatalog
      .engines()
      .filter((e) => e.available);
    const fallbackTarget =
      available.find((e) => e.id !== active.engineId)?.id ?? available[0]?.id;
    const resolvedTarget = targetEngineId || fallbackTarget;
    if (!resolvedTarget) {
      this.sessionStore.errorMessage.set('No available target engine found.');
      return;
    }
    this.openSwitchEngineModal(resolvedTarget);
  }

  openSwitchEngineModal(targetEngineId: string): void {
    const active = this.sessionStore.activeSession();
    if (!active) return;
    if (active.subagent) {
      this.sessionStore.errorMessage.set('Subagent sessions are read-only.');
      return;
    }
    if (this.sessionStore.streaming()) {
      this.sessionStore.errorMessage.set(
        'Wait for the current response to finish before switching engines.',
      );
      return;
    }
    this.sessionStore.errorMessage.set(null);
    this.switchEngineFlow.open(active.id, active.engineId, targetEngineId);
  }

  closeSwitchEngineModal(): void {
    this.switchEngineFlow.close();
  }

  onSwitchContextModeSelect(mode: SwitchEngineContextMode): void {
    this.switchEngineFlow.setContextMode(mode);
  }

  onSwitchInstructionsChange(value: string): void {
    this.switchEngineFlow.setInstructions(value);
  }

  onSwitchSummaryDraftChange(value: string): void {
    this.switchEngineFlow.setSummaryDraft(value);
  }

  runPrepareSwitchEngine(): Promise<void> {
    return this.switchEngineFlow.prepare();
  }

  confirmSwitchEngine(): Promise<void> {
    return this.switchEngineFlow.confirm((session) => {
      this.sessionStore.activeSession.set(session);
      this.engineCatalog.selectedEngineId.set(session.engineId);
      this.sessionStore.selectedModel.set(session.currentModelId ?? 'default');
      this.sessionStore.selectedMode.set(session.currentModeId);
      this.sessionStore.selectedThinking.set(session.currentThinkingLevel);
      this.sessionStore.upsertSessionSummary(session);
      void this.sessionStore.loadEngineModels(session.engineId);
      this.sessionStore.emitUiIntent({
        kind: 'scroll-to-bottom',
        force: false,
      });
    });
  }

  onModelChange(modelId: string): Promise<void> {
    return this.sessionStore.setModel(modelId);
  }

  onModeChange(modeId: string): Promise<void> {
    return this.sessionStore.setMode(modeId);
  }

  onThinkingChange(level: string): Promise<void> {
    return this.sessionStore.setThinking(level);
  }

  onRequestQuota(refresh: boolean): void {
    void this.loadEngineQuota(refresh);
  }

  onRefreshAllQuotas(): void {
    void this.engineCatalog.loadAllEngineQuotas(true);
  }

  onRefreshEngineQuota(engineId: string): void {
    void this.engineCatalog.loadEngineQuota(engineId, true);
  }

  private async loadEngineQuota(refresh: boolean): Promise<void> {
    const engineId = this.activeEngineId();
    if (!engineId || !this.activeEngineCapabilities()?.quota) {
      return;
    }
    await this.engineCatalog.loadEngineQuota(engineId, refresh);
  }

  openTuiAction(action: EngineTuiAction): void {
    const engineId =
      this.sessionStore.activeSession()?.engineId ??
      this.engineCatalog.selectedEngineId();
    if (!engineId) {
      return;
    }
    const cwd =
      this.sessionStore.activeSession()?.cwd ?? this.sessionStore.selectedCwd();
    if (this.vscode.isVsCode) {
      void this.terminalApi
        .openVsCodeTerminal(engineId, action.id, cwd)
        .catch((err) => {
          this.sessionStore.errorMessage.set(
            extractApiErrorMessage(err, 'Failed to open terminal'),
          );
        });
      return;
    }
    this.overlays.openTuiModal({
      engineId,
      actionId: action.id,
      title: action.label,
      cwd,
    });
  }

  loadEngineTuiActions(engineId: string): Promise<void> {
    return this.engineCatalog.loadEngineTuiActions(engineId);
  }

  private activeEngineId(): string | null {
    return (
      this.sessionStore.activeSession()?.engineId ??
      this.engineCatalog.selectedEngineId()
    );
  }

  private activeEngineCapabilities(): EngineInfo['capabilities'] | undefined {
    const id = this.activeEngineId();
    if (!id) return undefined;
    return this.engineCatalog.engines().find((e) => e.id === id)?.capabilities;
  }
}
