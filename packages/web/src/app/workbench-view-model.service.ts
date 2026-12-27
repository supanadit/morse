import { Injectable, computed, inject } from '@angular/core';
import type { ModelOption } from '@shared/domain/model-option';
import { isFileTabId } from '@shared/domain/workspace-paths';
import { isPromptTabId, PromptTabsService } from '@features/prompts/services/prompt-tabs.service';
import { EngineCatalogService } from '@features/sessions/services/engine-catalog.service';
import {
  DRAFT_TAB_PREFIX,
  SessionTabsService,
} from '@features/sessions/services/session-tabs.service';
import type { SessionTabItem } from '@features/sessions/models/session.models';
import { SessionStore } from '@features/sessions/services/session.store';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';

/**
 * Shared shell view-model derivations (open tabs, active file tab, workspace
 * context, engine model options) used by the root workbench and its shell
 * controllers.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchViewModelService {
  private readonly sessionStore = inject(SessionStore);
  private readonly sessionTabs = inject(SessionTabsService);
  private readonly promptTabs = inject(PromptTabsService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly engineCatalog = inject(EngineCatalogService);

  private readonly activeSessionTabMeta = computed(
    () => {
      const active = this.sessionStore.activeSession();
      return active
        ? { id: active.id, title: active.title, engineId: active.engineId }
        : null;
    },
    {
      equal: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.id === b.id &&
          a.title === b.title &&
          a.engineId === b.engineId),
    },
  );

  readonly activeFileTab = computed(() => {
    const id = this.sessionTabs.activeTabId();
    return isFileTabId(id) ? this.workspaceTabs.getTab(id) : undefined;
  });

  readonly activeWorkspaceCwd = computed(
    () =>
      this.sessionStore.activeSession()?.cwd ||
      this.sessionStore.selectedCwd() ||
      undefined,
  );

  readonly openTabs = computed<SessionTabItem[]>(() => {
    const byId = new Map(this.sessionStore.sessions().map((s) => [s.id, s]));
    const active = this.activeSessionTabMeta();
    const drafts = this.sessionTabs.draftTabs();
    return this.sessionTabs
      .openTabIds()
      .map((id): SessionTabItem | null => {
        if (isPromptTabId(id)) {
          const promptTab = this.promptTabs.getTab(id);
          if (!promptTab) {
            return null;
          }
          return {
            id,
            title: promptTab.title,
            engineId: 'prompt',
            streaming: false,
            isPrompt: true,
            dirty: promptTab.draft.dirty,
            tooltip: promptTab.draft.dirty
              ? `${promptTab.tooltip} (unsaved)`
              : promptTab.tooltip,
          };
        }
        if (isFileTabId(id)) {
          const fileTab = this.workspaceTabs.getTab(id);
          if (!fileTab) {
            return null;
          }
          return {
            id,
            title: fileTab.title,
            engineId: fileTab.language,
            streaming: false,
            isFile: true,
            tooltip: fileTab.path,
          };
        }
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          if (active && active.id === id) {
            return {
              id,
              title: active.title,
              engineId: active.engineId,
              streaming: this.sessionStore.streaming(),
            };
          }
          const meta = drafts[id];
          return {
            id,
            title: 'New session',
            engineId: meta?.engineId ?? '',
            streaming: false,
            isDraft: true,
          };
        }
        if (active && active.id === id) {
          return {
            id,
            title: active.title,
            engineId: active.engineId,
            streaming: this.sessionStore.streaming(),
          };
        }
        const summary = byId.get(id);
        if (!summary) {
          return null;
        }
        return {
          id,
          title: summary.title,
          engineId: summary.engineId,
          streaming: Boolean(summary.streaming),
        };
      })
      .filter((tab): tab is SessionTabItem => tab !== null);
  });

  readonly hasWorkspaceContext = computed(
    () =>
      this.openTabs().length > 0 ||
      this.activeFileTab() !== undefined ||
      this.sessionStore.activeSession() !== null,
  );

  readonly models = computed<ModelOption[]>(() => {
    const activeModels = this.sessionStore.activeSession()?.models;
    if (activeModels?.length) {
      return activeModels.map((m) => ({
        id: m.id,
        label: m.name,
        provider: m.provider,
        description: m.description,
        contextWindow: m.contextWindow,
        outputLimit: m.outputLimit,
        capabilities: m.capabilities,
      }));
    }
    const targetEngine =
      this.sessionStore.activeSession()?.engineId ??
      this.engineCatalog.selectedEngineId();
    if (
      this.engineCatalog.engineCatalogForId() === targetEngine &&
      this.engineCatalog.engineModels().length
    ) {
      return this.engineCatalog.engineModels();
    }
    if (
      this.engineCatalog.loadingModels() ||
      this.engineCatalog.loadingEngines()
    ) {
      return [];
    }
    return [{ id: 'default', label: 'Default model' }];
  });
}
