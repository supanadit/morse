import { Injectable, inject, signal } from '@angular/core';
import { readStorageJson, writeStorage } from '@core/utils/storage';
import { CodePinsService } from '@features/workspace/services/code-pins.service';
import { ComposerStateService } from '@features/composer/services/composer-state.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import {
  FILE_TAB_PREFIX,
  isFileTabId,
  isMentionTabId,
} from '@shared/domain/workspace-paths';
import {
  PromptTabsService,
  isPromptTabId,
} from '@features/prompts/services/prompt-tabs.service';

export const STORAGE_OPEN_TABS_KEY = 'morse.v2.openTabs';
export const STORAGE_ACTIVE_TAB_KEY = 'morse.v2.activeTabId';
export const STORAGE_DRAFT_TABS_KEY = 'morse.v2.draftTabs';
export const DRAFT_TAB_PREFIX = 'draft:';

export interface DraftTabMeta {
  cwd?: string;
  engineId?: string;
}

/**
 * Owns open session/draft tab IDs, draft tab metadata, active tab selection,
 * localStorage persistence, and tab lifecycle mutations.
 */
@Injectable({ providedIn: 'root' })
export class SessionTabsService {
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly promptTabs = inject(PromptTabsService);
  private readonly codePins = inject(CodePinsService);
  private readonly composerState = inject(ComposerStateService);

  readonly openTabIds = signal<string[]>([]);
  readonly draftTabs = signal<Record<string, DraftTabMeta>>({});
  readonly activeTabId = signal<string | null>(null);

  setDraftTabs(drafts: Record<string, DraftTabMeta>): void {
    this.draftTabs.set(drafts);
    writeStorage(STORAGE_DRAFT_TABS_KEY, JSON.stringify(drafts));
  }

  ensureTabOpen(id: string): void {
    const current = this.openTabIds();
    if (!current.includes(id)) {
      this.setOpenTabIds([...current, id]);
    }
  }

  setOpenTabIds(ids: string[]): void {
    this.openTabIds.set(ids);
    const persistable = ids.filter(
      (id) => !id.startsWith(FILE_TAB_PREFIX) && !isMentionTabId(id),
    );
    writeStorage(STORAGE_OPEN_TABS_KEY, JSON.stringify(persistable));
  }

  persistActiveTab(id: string | null): void {
    try {
      if (id) {
        globalThis.localStorage?.setItem(STORAGE_ACTIVE_TAB_KEY, id);
      } else {
        globalThis.localStorage?.removeItem(STORAGE_ACTIVE_TAB_KEY);
      }
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }

  promoteDraftTab(draftId: string, sessionId: string): void {
    this.workspaceTabs.rekeySession(draftId, sessionId);
    this.codePins.rekeySession(draftId, sessionId);
    this.composerState.rekeySession(draftId, sessionId);
    const tabs = this.openTabIds();
    const replaced = tabs.map((t) => (t === draftId ? sessionId : t));
    this.setOpenTabIds([...new Set(replaced)]);
    const nextDrafts = { ...this.draftTabs() };
    delete nextDrafts[draftId];
    this.setDraftTabs(nextDrafts);
  }

  closeTab(
    id: string,
    onCloseSession?: (sessionId: string) => void,
  ): { closedActive: boolean; fallbackId: string | undefined } {
    const tabs = this.openTabIds();
    const idx = tabs.indexOf(id);
    if (idx < 0) {
      return { closedActive: false, fallbackId: undefined };
    }
    const nextTabs = tabs.filter((tabId) => tabId !== id);
    this.setOpenTabIds(nextTabs);
    if (isFileTabId(id)) {
      this.workspaceTabs.closeTab(id);
    } else if (isPromptTabId(id)) {
      this.promptTabs.closeTab(id);
    } else if (id.startsWith(DRAFT_TAB_PREFIX)) {
      this.workspaceTabs.closeSessionChips(id);
      this.codePins.clearSession(id);
      this.composerState.deleteSession(id);
      const nextDrafts = { ...this.draftTabs() };
      delete nextDrafts[id];
      this.setDraftTabs(nextDrafts);
    } else {
      this.workspaceTabs.closeSessionChips(id);
      this.codePins.clearSession(id);
      onCloseSession?.(id);
    }
    const closedActive = this.activeTabId() === id;
    const fallbackId = closedActive
      ? nextTabs[Math.min(idx, nextTabs.length - 1)]
      : undefined;
    return { closedActive, fallbackId };
  }

  closeOtherTabs(id: string): boolean {
    const tabs = this.openTabIds();
    if (!tabs.includes(id)) return false;
    for (const tabId of tabs) {
      if (tabId !== id && tabId.startsWith(DRAFT_TAB_PREFIX)) {
        this.composerState.deleteSession(tabId);
      }
    }
    this.setOpenTabIds([id]);
    const nextDrafts: Record<string, DraftTabMeta> = {};
    const existing = this.draftTabs()[id];
    if (id.startsWith(DRAFT_TAB_PREFIX) && existing) {
      nextDrafts[id] = existing;
    }
    this.setDraftTabs(nextDrafts);
    return this.activeTabId() !== id;
  }

  closeTabsToRight(id: string): boolean {
    const tabs = this.openTabIds();
    const idx = tabs.indexOf(id);
    if (idx < 0 || idx === tabs.length - 1) return false;
    const nextTabs = tabs.slice(0, idx + 1);
    const keepSet = new Set(nextTabs);
    for (const tabId of tabs) {
      if (!keepSet.has(tabId) && tabId.startsWith(DRAFT_TAB_PREFIX)) {
        this.composerState.deleteSession(tabId);
      }
    }
    this.setOpenTabIds(nextTabs);
    const nextDrafts: Record<string, DraftTabMeta> = {};
    for (const [k, v] of Object.entries(this.draftTabs())) {
      if (keepSet.has(k)) nextDrafts[k] = v;
    }
    this.setDraftTabs(nextDrafts);
    const activeId = this.activeTabId();
    return Boolean(activeId && !keepSet.has(activeId));
  }

  closeAllTabs(): void {
    for (const id of this.openTabIds()) {
      if (isFileTabId(id)) {
        this.workspaceTabs.closeTab(id);
      } else if (isPromptTabId(id)) {
        this.promptTabs.closeTab(id);
      } else {
        this.workspaceTabs.closeSessionChips(id);
        this.codePins.clearSession(id);
        if (id.startsWith(DRAFT_TAB_PREFIX)) {
          this.composerState.deleteSession(id);
        }
      }
    }
    this.setOpenTabIds([]);
    this.setDraftTabs({});
  }

  reorderTabs(fromIndex: number, toIndex: number): void {
    const tabs = [...this.openTabIds()];
    if (
      fromIndex < 0 ||
      fromIndex >= tabs.length ||
      toIndex < 0 ||
      toIndex >= tabs.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const [moved] = tabs.splice(fromIndex, 1);
    if (!moved) return;
    tabs.splice(toIndex, 0, moved);
    this.setOpenTabIds(tabs);
  }

  restorePersistedTabs(
    knownIds: ReadonlySet<string>,
    serverSnapshot?: {
      openTabIds: readonly string[];
      activeTabId: string | null;
      draftTabs: Record<string, DraftTabMeta>;
    },
    validPromptTabIds: ReadonlySet<string> = new Set(),
  ): string | undefined {
    const rawOpen =
      serverSnapshot !== undefined
        ? serverSnapshot.openTabIds
        : readStorageJson<unknown>(STORAGE_OPEN_TABS_KEY, null);
    if (!Array.isArray(rawOpen)) return undefined;

    const rawDrafts =
      serverSnapshot !== undefined
        ? serverSnapshot.draftTabs
        : readStorageJson<unknown>(STORAGE_DRAFT_TABS_KEY, null);
    const parsedDrafts: Record<string, DraftTabMeta> =
      rawDrafts && typeof rawDrafts === 'object' && !Array.isArray(rawDrafts)
        ? (rawDrafts as Record<string, DraftTabMeta>)
        : {};

    let savedActive: string | null = null;
    if (serverSnapshot !== undefined) {
      savedActive = serverSnapshot.activeTabId;
    } else {
      try {
        savedActive =
          globalThis.localStorage?.getItem(STORAGE_ACTIVE_TAB_KEY) ?? null;
      } catch {
        savedActive = null;
      }
    }

    const validIds = rawOpen.filter(
      (item): item is string =>
        typeof item === 'string' &&
        (item.startsWith(DRAFT_TAB_PREFIX) ||
          knownIds.has(item) ||
          validPromptTabIds.has(item)),
    );
    const deduped = [...new Set(validIds)];
    const keepDrafts: Record<string, DraftTabMeta> = {};
    for (const id of deduped) {
      if (id.startsWith(DRAFT_TAB_PREFIX)) {
        keepDrafts[id] = parsedDrafts[id] ?? {};
      }
    }
    this.setDraftTabs(keepDrafts);
    this.setOpenTabIds(deduped);

    return savedActive && deduped.includes(savedActive)
      ? savedActive
      : deduped[0];
  }
}
