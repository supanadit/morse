import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  DiffViewMode,
  GitStatus,
  PersistedFileTab,
} from '@morse/protocol';
import { fileBaseName, fileDirName, languageLabelForPath } from '@shared/utils/file-tree';
import { statusByPath, type ChangeKind } from '@shared/domain/git-status';
import { readStorage, writeStorageBool } from '@core/utils/storage';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import {
  makeFileTabId,
  normalizeRelativePath,
} from '@shared/domain/workspace-paths';
import type { FileTabState } from '../models/workspace-tab.models';
import { WorkspaceIndexService } from './workspace-index.service';
import {
  loadDiffTabPatch,
  loadFileTabPatch,
} from '../utils/workspace-file-loaders';

export const STORAGE_WORD_WRAP_KEY = 'morse.v2.codeViewerWrap';
const MOBILE_WRAP_MEDIA = '(max-width: 900px)';

/**
 * Signal-based store for open read-only code-viewer tabs, per-session file
 * chips, and cached git status / file indexes per workspace root.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceTabsService {
  private readonly api = inject(WorkspaceApiService);
  private readonly workspaceIndex = inject(WorkspaceIndexService);

  private readonly tabsMap = signal<ReadonlyMap<string, FileTabState>>(new Map());
  private readonly preferredDiffMode = signal<DiffViewMode>('file');
  private readonly wordWrapState = signal<boolean>(readStoredWordWrap());
  private readonly scrollStates = new Map<
    string,
    { scrollTop: number; consumedNonce: number }
  >();
  private nonceSeq = 1;

  readonly tabs = computed(() => [...this.tabsMap().values()]);
  readonly wordWrap = this.wordWrapState.asReadonly();

  setWordWrap(enabled: boolean): void {
    this.wordWrapState.set(enabled);
    writeStorageBool(STORAGE_WORD_WRAP_KEY, enabled);
  }

  toggleWordWrap(): void {
    this.setWordWrap(!this.wordWrapState());
  }

  getTab(id: string | null | undefined): FileTabState | undefined {
    if (!id) return undefined;
    return this.tabsMap().get(id);
  }

  /** File chips attached to `sessionId` (shown in the strip's second row). */
  chipsForSession(sessionId: string | undefined): FileTabState[] {
    if (!sessionId) return [];
    return this.tabs().filter(
      (tab) => tab.mention === true && tab.sessionId === sessionId,
    );
  }

  /** Owning session id if `id` refers to a session-attached file chip. */
  chipOwner(id: string | null | undefined): string | undefined {
    const tab = this.getTab(id);
    return tab?.mention ? tab.sessionId : undefined;
  }

  gitStatusFor(cwd: string | undefined): GitStatus | undefined {
    return this.workspaceIndex.gitStatusFor(cwd);
  }

  statusMapFor(cwd: string | undefined): Map<string, ChangeKind> {
    return this.workspaceIndex.statusMapFor(cwd);
  }

  filesFor(cwd: string | undefined): readonly string[] {
    return this.workspaceIndex.filesFor(cwd);
  }

  setGitStatus(cwd: string, status: GitStatus): void {
    if (!cwd) return;
    this.workspaceIndex.setGitStatus(cwd, status);
    const dirty = statusByPath(status);
    this.tabsMap.update((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, tab] of prev) {
        if (tab.commitHash || tab.diff === undefined) continue;
        const target = this.workspaceIndex.resolveRepoTarget(tab.cwd, tab.path);
        if (target.cwd === cwd && !dirty.has(target.path)) {
          next.set(id, { ...tab, diff: undefined, diffError: undefined });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  async refreshGitStatus(cwd: string): Promise<GitStatus | undefined> {
    if (!cwd) return undefined;
    const status = await this.workspaceIndex.fetchGitStatus(cwd);
    if (status) {
      this.setGitStatus(cwd, status);
    }
    return status;
  }

  async refreshWorkspaceGitStatus(
    cwd: string,
    options: { ensureRepos?: boolean; refreshRepos?: boolean } = {},
  ): Promise<void> {
    if (!cwd) return;
    await this.workspaceIndex.refreshWorkspaceGitStatus(cwd, {
      ...options,
      onStatus: (root, status) => this.setGitStatus(root, status),
    });
  }

  async reloadTabsForCwd(cwd: string): Promise<void> {
    if (!cwd) return;
    const matching = this.tabs().filter((tab) => tab.cwd === cwd);
    await Promise.all(matching.map((tab) => this.reload(tab.id)));
  }

  async refreshFilesIndex(cwd: string): Promise<readonly string[]> {
    return this.workspaceIndex.refreshFilesIndex(cwd);
  }

  openFile(
    cwd: string,
    rawPath: string,
    options: {
      sessionId?: string;
      line?: number;
      endLine?: number;
      mode?: DiffViewMode;
      commitHash?: string;
    } = {},
  ): FileTabState {
    const path = normalizeRelativePath(rawPath);
    const sessionId = options.sessionId?.trim() || undefined;
    const mention = Boolean(sessionId);
    const id = makeFileTabId(cwd, path, sessionId);
    const existing = this.tabsMap().get(id);
    const focusNonce =
      options.line !== undefined ? this.nonceSeq++ : existing?.focusNonce ?? 0;

    if (existing) {
      const updated: FileTabState = {
        ...existing,
        ...(options.line !== undefined
          ? {
              focusLine: options.line,
              focusEndLine: options.endLine,
              focusNonce,
            }
          : {}),
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
        ...(options.commitHash !== undefined
          ? { commitHash: options.commitHash }
          : {}),
      };
      this.tabsMap.update((prev) => {
        const next = new Map(prev);
        next.set(id, updated);
        return next;
      });
      if (
        updated.mode !== 'file' &&
        updated.diff === undefined &&
        !updated.diffLoading
      ) {
        void this.loadDiff(id);
      }
      return updated;
    }

    const mode: DiffViewMode =
      options.mode ?? (options.commitHash ? 'unified' : 'file');
    const tab: FileTabState = {
      id,
      ...(sessionId ? { sessionId, mention } : {}),
      cwd,
      path,
      title: fileBaseName(path),
      language: languageLabelForPath(path),
      content: '',
      size: 0,
      binary: false,
      truncated: false,
      loading: true,
      diffLoading: false,
      mode,
      ...(options.commitHash ? { commitHash: options.commitHash } : {}),
      ...(options.line !== undefined ? { focusLine: options.line } : {}),
      ...(options.endLine !== undefined ? { focusEndLine: options.endLine } : {}),
      focusNonce,
      reloadNonce: 0,
    };

    this.tabsMap.update((prev) => {
      const next = new Map(prev);
      next.set(id, tab);
      return next;
    });

    void this.loadFile(id);
    const target = this.workspaceIndex.resolveRepoTarget(cwd, path);
    void this.refreshGitStatus(target.cwd);
    if (mode !== 'file') {
      void this.loadDiff(id);
    }
    return tab;
  }

  closeTab(id: string): void {
    this.scrollStates.delete(id);
    this.tabsMap.update((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }

  closeSessionChips(sessionId: string): void {
    this.tabsMap.update((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, tab] of prev) {
        if (tab.mention && tab.sessionId === sessionId) {
          next.delete(id);
          this.scrollStates.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  /**
   * Compact serializable list of open file tabs and per-session file chips
   * (content and diff reload fresh from disk on restore).
   */
  serializeTabs(): PersistedFileTab[] {
    return this.tabs().map((tab) => ({
      id: tab.id,
      ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
      ...(tab.mention ? { mention: true } : {}),
      cwd: tab.cwd,
      path: tab.path,
      mode: tab.mode,
      ...(tab.commitHash ? { commitHash: tab.commitHash } : {}),
      ...(tab.focusLine !== undefined ? { focusLine: tab.focusLine } : {}),
      ...(tab.focusEndLine !== undefined
        ? { focusEndLine: tab.focusEndLine }
        : {}),
    }));
  }

  /**
   * Reopens persisted file tabs and per-session file chips in their original
   * order and reloads their contents/diffs from disk.
   */
  restoreTabs(tabs: readonly PersistedFileTab[] | undefined): void {
    if (!Array.isArray(tabs) || tabs.length === 0) return;
    for (const item of tabs) {
      if (!item?.cwd || !item?.path) continue;
      this.openFile(item.cwd, item.path, {
        ...(item.mention && item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.focusLine !== undefined ? { line: item.focusLine } : {}),
        ...(item.focusEndLine !== undefined
          ? { endLine: item.focusEndLine }
          : {}),
        ...(item.mode ? { mode: item.mode } : {}),
        ...(item.commitHash ? { commitHash: item.commitHash } : {}),
      });
    }
  }

  /**
   * Closes every other file chip belonging to the same session as `chipId`,
   * keeping `chipId` itself and leaving standalone/other-session tabs alone.
   */
  closeOtherChips(chipId: string): string | undefined {
    const keep = this.tabsMap().get(chipId);
    if (!keep?.mention || !keep.sessionId) return undefined;
    const owner = keep.sessionId;
    this.tabsMap.update((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, tab] of prev) {
        if (tab.mention && tab.sessionId === owner && id !== chipId) {
          next.delete(id);
          this.scrollStates.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    return owner;
  }

  /**
   * Closes every file chip sitting to the right of `chipId` within its owning
   * session's chip row. Returns the closed chip ids and owning session id.
   */
  closeChipsToRight(
    chipId: string,
  ): { owner: string; closedIds: string[] } | undefined {
    const anchor = this.tabsMap().get(chipId);
    if (!anchor?.mention || !anchor.sessionId) return undefined;
    const owner = anchor.sessionId;
    const row = this.chipsForSession(owner);
    const index = row.findIndex((chip) => chip.id === chipId);
    if (index === -1 || index >= row.length - 1) {
      return { owner, closedIds: [] };
    }
    const closedIds = row.slice(index + 1).map((chip) => chip.id);
    const closedSet = new Set(closedIds);
    for (const id of closedIds) {
      this.scrollStates.delete(id);
    }
    this.tabsMap.update((prev) => {
      const next = new Map(prev);
      for (const id of closedSet) {
        next.delete(id);
      }
      return next;
    });
    return { owner, closedIds };
  }

  rekeySession(fromSessionId: string, toSessionId: string): void {
    if (fromSessionId === toSessionId) return;
    this.tabsMap.update((prev) => {
      let changed = false;
      const next = new Map<string, FileTabState>();
      for (const [id, tab] of prev) {
        if (tab.mention && tab.sessionId === fromSessionId) {
          const newId = makeFileTabId(tab.cwd, tab.path, toSessionId);
          const savedScroll = this.scrollStates.get(id);
          if (savedScroll) {
            this.scrollStates.delete(id);
            this.scrollStates.set(newId, savedScroll);
          }
          next.set(newId, { ...tab, id: newId, sessionId: toSessionId });
          changed = true;
        } else {
          next.set(id, tab);
        }
      }
      return changed ? next : prev;
    });
  }

  /**
   * Returns the last saved scroll position for `id` unless a newer explicit
   * line-jump (`focusNonce`) has been requested since the user last scrolled.
   */
  getRestorableScrollTop(id: string): number | undefined {
    const tab = this.tabsMap().get(id);
    const saved = this.scrollStates.get(id);
    if (!tab || !saved) return undefined;
    if (tab.focusLine !== undefined && tab.focusNonce !== saved.consumedNonce) {
      return undefined;
    }
    return saved.scrollTop;
  }

  setScrollTop(id: string, scrollTop: number): void {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    this.scrollStates.set(id, {
      scrollTop: Math.max(0, scrollTop),
      consumedNonce: tab.focusNonce,
    });
  }

  setMode(id: string, mode: DiffViewMode): void {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    if (mode !== 'file') {
      this.preferredDiffMode.set(mode);
    }
    this.patchTab(id, { mode });
    if (mode !== 'file' && tab.diff === undefined && !tab.diffLoading) {
      void this.loadDiff(id);
    }
  }

  ensureDiff(id: string): void {
    const tab = this.tabsMap().get(id);
    if (
      !tab ||
      tab.binary ||
      tab.diff !== undefined ||
      tab.diffLoading ||
      tab.diffError
    ) {
      return;
    }
    void this.loadDiff(id);
  }

  jumpToLine(id: string, line: number, endLine?: number): void {
    this.patchTab(id, {
      focusLine: line,
      focusEndLine: endLine,
      focusNonce: this.nonceSeq++,
    });
  }

  async reload(id: string): Promise<void> {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    this.patchTab(id, { reloadNonce: (tab.reloadNonce ?? 0) + 1 });
    const target = this.workspaceIndex.resolveRepoTarget(tab.cwd, tab.path);
    const tasks: Promise<unknown>[] = [
      this.loadFile(id),
      this.refreshGitStatus(target.cwd),
    ];
    if (
      tab.mode !== 'file' ||
      tab.diff !== undefined ||
      this.workspaceIndex.fileChangeKindFor(tab.cwd, tab.path) !== undefined
    ) {
      tasks.push(this.loadDiff(id));
    }
    await Promise.all(tasks);
  }

  directoryLabel(tab: Pick<FileTabState, 'path'>): string {
    return fileDirName(tab.path);
  }

  private async loadFile(id: string): Promise<void> {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    this.patchTab(id, { loading: true, error: undefined });
    this.patchTab(id, await loadFileTabPatch(this.api, tab));
  }

  private async loadDiff(id: string): Promise<void> {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    this.patchTab(id, { diffLoading: true, diffError: undefined });
    const target = this.workspaceIndex.resolveRepoTarget(tab.cwd, tab.path);
    this.patchTab(
      id,
      await loadDiffTabPatch(this.api, {
        cwd: target.cwd,
        path: target.path,
        commitHash: tab.commitHash,
      }),
    );
  }

  private patchTab(id: string, patch: Partial<FileTabState>): void {
    this.tabsMap.update((prev) => {
      const existing = prev.get(id);
      if (!existing) return prev;
      const next = new Map(prev);
      next.set(id, { ...existing, ...patch });
      return next;
    });
  }
}

function readStoredWordWrap(): boolean {
  const raw = readStorage(STORAGE_WORD_WRAP_KEY);
  if (raw === '1') return true;
  if (raw === '0') return false;
  const isCompact =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(MOBILE_WRAP_MEDIA).matches;
  return !isCompact;
}

