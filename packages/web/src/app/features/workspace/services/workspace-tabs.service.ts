import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  DiffViewMode,
  GitStatus,
  PersistedFileTab,
} from '@morse/protocol';
import { fileBaseName, fileDirName, languageLabelForPath } from '@shared/utils/file-tree';
import { statusByPath, type ChangeKind } from '@features/git/utils/git-status';
import { readStorage, writeStorageBool } from '@core/utils/storage';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { WorkspaceApiService } from '@core/api/workspace-api.service';

export const FILE_TAB_PREFIX = 'file:';
export const MENTION_TAB_PREFIX = 'mention:';
export const STORAGE_WORD_WRAP_KEY = 'morse.v2.codeViewerWrap';
const MOBILE_WRAP_MEDIA = '(max-width: 900px)';

export interface FileTabState {
  /**
   * `mention:<sessionId>:<path>` when attached to a session (shown as a chip in
   * the second row), or `file:<cwd>::<path>` when opened standalone with no session.
   */
  readonly id: string;
  /** Owning session/draft id when this file is shown as a session chip. */
  readonly sessionId?: string;
  /** True when rendered in the second row of chips beneath the session tabs. */
  readonly mention?: boolean;
  readonly cwd: string;
  readonly path: string;
  readonly title: string;
  readonly language: string;
  readonly content: string;
  readonly size: number;
  readonly binary: boolean;
  readonly mimeType?: string;
  readonly truncated: boolean;
  readonly loading: boolean;
  readonly error?: string;
  readonly diff?: string;
  readonly diffLoading: boolean;
  readonly diffError?: string;
  readonly mode: DiffViewMode;
  readonly commitHash?: string;
  readonly focusLine?: number;
  readonly focusEndLine?: number;
  readonly focusNonce: number;
  readonly reloadNonce?: number;
}

export function isFileTabId(id: string | null | undefined): boolean {
  return (
    typeof id === 'string' &&
    (id.startsWith(FILE_TAB_PREFIX) || id.startsWith(MENTION_TAB_PREFIX))
  );
}

export function isMentionTabId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(MENTION_TAB_PREFIX);
}

export function makeFileTabId(
  cwd: string,
  path: string,
  sessionId?: string,
): string {
  if (sessionId) {
    return `${MENTION_TAB_PREFIX}${sessionId}:${path}`;
  }
  return `${FILE_TAB_PREFIX}${cwd}::${path}`;
}

/**
 * Returns the set of basenames appearing more than once across `tabs` so chips
 * only spend a second line on the directory path when disambiguation helps.
 */
export function duplicateBasenames(
  tabs: readonly Pick<FileTabState, 'title'>[],
): Set<string> {
  const counts = new Map<string, number>();
  for (const tab of tabs) {
    const key = tab.title.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) dupes.add(key);
  }
  return dupes;
}

/**
 * Signal-based store for open read-only code-viewer tabs, per-session file
 * chips, and cached git status / file indexes per workspace root.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceTabsService {
  private readonly api = inject(WorkspaceApiService);

  private readonly tabsMap = signal<ReadonlyMap<string, FileTabState>>(new Map());
  private readonly gitStatusMap = signal<ReadonlyMap<string, GitStatus>>(new Map());
  private readonly filesIndexMap = signal<ReadonlyMap<string, readonly string[]>>(
    new Map(),
  );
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
    if (!cwd) return undefined;
    return this.gitStatusMap().get(cwd);
  }

  statusMapFor(cwd: string | undefined): Map<string, ChangeKind> {
    return statusByPath(this.gitStatusFor(cwd));
  }

  filesFor(cwd: string | undefined): readonly string[] {
    if (!cwd) return [];
    return this.filesIndexMap().get(cwd) ?? [];
  }

  setGitStatus(cwd: string, status: GitStatus): void {
    if (!cwd) return;
    this.gitStatusMap.update((prev) => {
      const next = new Map(prev);
      next.set(cwd, status);
      return next;
    });
    const dirty = statusByPath(status);
    this.tabsMap.update((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [id, tab] of prev) {
        if (
          tab.cwd === cwd &&
          !tab.commitHash &&
          tab.diff !== undefined &&
          !dirty.has(tab.path)
        ) {
          next.set(id, { ...tab, diff: undefined, diffError: undefined });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  async refreshGitStatus(cwd: string): Promise<GitStatus | undefined> {
    if (!cwd) return undefined;
    try {
      const status = await this.api.gitStatus(cwd);
      this.setGitStatus(cwd, status);
      return status;
    } catch {
      return undefined;
    }
  }

  async reloadTabsForCwd(cwd: string): Promise<void> {
    if (!cwd) return;
    const matching = this.tabs().filter((tab) => tab.cwd === cwd);
    await Promise.all(matching.map((tab) => this.reload(tab.id)));
  }

  async refreshFilesIndex(cwd: string): Promise<readonly string[]> {
    if (!cwd) return [];
    try {
      const listing = await this.api.listFiles(cwd);
      this.filesIndexMap.update((prev) => {
        const next = new Map(prev);
        next.set(cwd, listing.files);
        return next;
      });
      return listing.files;
    } catch {
      return this.filesFor(cwd);
    }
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
    void this.refreshGitStatus(cwd);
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
    const tasks: Promise<unknown>[] = [
      this.loadFile(id),
      this.refreshGitStatus(tab.cwd),
    ];
    if (
      tab.mode !== 'file' ||
      tab.diff !== undefined ||
      this.statusMapFor(tab.cwd).has(tab.path)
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
    try {
      const preview = await this.api.readFile(tab.cwd, tab.path);
      this.patchTab(id, {
        content: preview.content,
        size: preview.size,
        binary: preview.binary,
        mimeType: preview.mimeType,
        truncated: preview.truncated,
        loading: false,
        error: undefined,
      });
    } catch (error) {
      this.patchTab(id, {
        loading: false,
        error: extractApiErrorMessage(error, 'Failed to read file'),
      });
    }
  }

  private async loadDiff(id: string): Promise<void> {
    const tab = this.tabsMap().get(id);
    if (!tab) return;
    this.patchTab(id, { diffLoading: true, diffError: undefined });
    try {
      const result = await this.api.gitDiff(tab.cwd, tab.path, tab.commitHash);
      this.patchTab(id, {
        diff: result.diff,
        diffLoading: false,
        diffError: undefined,
      });
    } catch (error) {
      this.patchTab(id, {
        diffLoading: false,
        diffError: extractApiErrorMessage(error, 'Failed to load diff'),
      });
    }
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

export function normalizeRelativePath(raw: string): string {
  return raw
    .trim()
    .split('\\')
    .join('/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Resolve a `file://` URI path against the active workspace root, returning
 * the project-relative path when it lives inside `cwd`, or `undefined`.
 */
export function relativePathWithinWorkspace(
  absoluteFilePath: string,
  workspaceCwd: string | undefined,
): string | undefined {
  if (!workspaceCwd) return undefined;
  const normFile = absoluteFilePath
    .split('\\')
    .join('/')
    .replace(/^\/+([a-zA-Z]:\/)/, '$1');
  const normRoot = workspaceCwd
    .split('\\')
    .join('/')
    .replace(/^\/+([a-zA-Z]:\/)/, '$1')
    .replace(/\/+$/, '');
  const isWindows = /^[a-zA-Z]:\//.test(normRoot);
  const cmpFile = isWindows ? normFile.toLowerCase() : normFile;
  const cmpRoot = isWindows ? normRoot.toLowerCase() : normRoot;
  if (!cmpFile.startsWith(`${cmpRoot}/`)) {
    return undefined;
  }
  return normFile.slice(normRoot.length + 1);
}
