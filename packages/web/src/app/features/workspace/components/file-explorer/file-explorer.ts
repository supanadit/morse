import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import type { WorkspaceDirItem } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import {
  WorkspaceChangesService,
  workspaceChangeMatches,
} from '@features/workspace/services/workspace-changes.service';
import {
  fileBaseName,
  fileDirName,
  fileIconKind,
  rankFiles,
  type FileIconKind,
  type FileMatch,
} from '@shared/utils/file-tree';
import {
  dirStatusByPath,
  formatDirChangeSummary,
  type ChangeKind,
  type DirChangeSummary,
} from '@shared/domain/git-status';
import { readStorageJson, writeStorageJson } from '@core/utils/storage';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { setWorkspaceDragData } from '@shared/domain/workspace-drag';
import { FileIcon } from '@shared/ui/file-icon/file-icon';

interface TreeRow {
  readonly key: string;
  readonly name: string;
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly icon: FileIconKind;
  readonly depth: number;
  readonly expanded: boolean;
  readonly loading: boolean;
  readonly badge?: ChangeKind;
  readonly dirSummary?: DirChangeSummary;
  readonly title: string;
}

const EXPANDED_STORAGE_PREFIX = 'morse.v2.explorerExpanded:';
const DRAG_HINT = 'Drag to composer to pin or Shift+drag to @mention';

/**
 * Lazy-expanding workspace file tree with flat search filtering and git status
 * badges. Only rendered in the browser host (VS Code provides its own Explorer).
 */
@Component({
  selector: 'app-file-explorer',
  imports: [FileIcon],
  templateUrl: './file-explorer.html',
  styleUrl: './file-explorer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FileExplorer {
  readonly cwd = input<string | undefined>(undefined);
  readonly activeFilePath = input<string | undefined>(undefined);

  readonly openFile = output<string>();
  readonly closePanel = output<void>();

  private readonly api = inject(WorkspaceApiService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly workspaceChanges = inject(WorkspaceChangesService);

  protected readonly searchQuery = signal('');
  protected readonly changesOnly = signal(false);
  protected readonly loadingRoot = signal(false);
  protected readonly rootError = signal<string | undefined>(undefined);
  protected readonly draggingKey = signal<string | null>(null);

  private readonly dirCache = signal<ReadonlyMap<string, readonly WorkspaceDirItem[]>>(
    new Map(),
  );
  private readonly expandedDirs = signal<ReadonlySet<string>>(new Set());
  private readonly loadingDirs = signal<ReadonlySet<string>>(new Set());

  protected readonly statusMap = computed(() =>
    this.workspaceTabs.statusMapFor(this.cwd()),
  );
  protected readonly dirStatusMap = computed(() =>
    dirStatusByPath(this.statusMap()),
  );
  protected readonly changedCount = computed(() => this.statusMap().size);
  protected readonly flatFiles = computed(() =>
    this.workspaceTabs.filesFor(this.cwd()),
  );
  protected readonly showingFlatList = computed(
    () => this.changesOnly() || this.searchQuery().trim().length > 0,
  );
  protected readonly flatMatches = computed<FileMatch[]>(() => {
    const query = this.searchQuery().trim();
    if (this.changesOnly()) {
      const changedPaths = [...this.statusMap().keys()];
      if (query) {
        return rankFiles(changedPaths, query, changedPaths.length);
      }
      changedPaths.sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' }),
      );
      return changedPaths.map((path) => ({
        path,
        name: fileBaseName(path),
        dir: fileDirName(path),
      }));
    }
    if (!query) return [];
    return rankFiles(this.flatFiles(), query, 80);
  });

  protected readonly iconForPath = (path: string): FileIconKind =>
    fileIconKind(path, false);

  protected readonly rows = computed<TreeRow[]>(() => {
    const cache = this.dirCache();
    const expanded = this.expandedDirs();
    const loading = this.loadingDirs();
    const badges = this.statusMap();
    const dirSummaries = this.dirStatusMap();
    const out: TreeRow[] = [];

    const visit = (dirPath: string, depth: number) => {
      const entries = cache.get(dirPath) ?? [];
      for (const entry of entries) {
        const isDir = entry.kind === 'dir';
        const isExpanded = isDir && expanded.has(entry.path);
        const dirSummary = isDir ? dirSummaries.get(entry.path) : undefined;
        const title = dirSummary
          ? `${formatDirChangeSummary(entry.path, dirSummary, badges)}\n\n${DRAG_HINT}`
          : `${entry.path} — ${DRAG_HINT}`;
        out.push({
          key: `${entry.kind}:${entry.path}`,
          name: entry.name,
          path: entry.path,
          kind: entry.kind,
          icon: fileIconKind(entry.name, isDir, isExpanded),
          depth,
          expanded: isExpanded,
          loading: loading.has(entry.path),
          badge: badges.get(entry.path),
          dirSummary,
          title,
        });
        if (isExpanded) {
          visit(entry.path, depth + 1);
        }
      }
    };

    visit('', 0);
    return out;
  });

  constructor() {
    effect(() => {
      const cwd = this.cwd();
      untracked(() => this.resetForCwd(cwd));
    });
    effect(() => {
      const seq = this.workspaceChanges.seq();
      if (seq === 0) return;
      const event = this.workspaceChanges.latest();
      if (!event) return;
      untracked(() => {
        const cwd = this.cwd();
        if (!cwd) return;
        if (workspaceChangeMatches(event, cwd, 'fs')) {
          const expanded = this.expandedDirs();
          const dirsToReload = event.dirs?.length
            ? event.dirs.filter((dir) => dir === '' || expanded.has(dir))
            : ['', ...expanded];
          for (const dir of dirsToReload) {
            void this.loadDir(cwd, dir, dir === '');
          }
          if (this.showingFlatList()) {
            void this.workspaceTabs.refreshFilesIndex(cwd);
          }
        }
        if (workspaceChangeMatches(event, cwd, 'git-status')) {
          void this.workspaceTabs.refreshWorkspaceGitStatus(cwd, {
            refreshRepos: true,
          });
        }
      });
    });
  }

  protected onSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchQuery.set(value);
    const cwd = this.cwd();
    if (
      value.trim() &&
      !this.changesOnly() &&
      cwd &&
      this.flatFiles().length === 0
    ) {
      void this.workspaceTabs.refreshFilesIndex(cwd);
    }
  }

  protected toggleChangesOnly(): void {
    this.changesOnly.update((prev) => !prev);
  }

  protected refresh(): void {
    const cwd = this.cwd();
    if (!cwd) return;
    this.dirCache.set(new Map());
    void this.loadDir(cwd, '', true);
    void this.workspaceTabs.refreshWorkspaceGitStatus(cwd, {
      refreshRepos: true,
    });
    void this.workspaceTabs.refreshFilesIndex(cwd);
    for (const dir of this.expandedDirs()) {
      void this.loadDir(cwd, dir, false);
    }
  }

  protected onRowClick(row: TreeRow): void {
    if (row.kind === 'file') {
      this.openFile.emit(row.path);
      return;
    }
    const cwd = this.cwd();
    if (!cwd) return;
    const next = new Set(this.expandedDirs());
    if (next.has(row.path)) {
      next.delete(row.path);
    } else {
      next.add(row.path);
      if (!this.dirCache().has(row.path)) {
        void this.loadDir(cwd, row.path, false);
      }
    }
    this.expandedDirs.set(next);
    this.persistExpanded(cwd, next);
  }

  protected onMatchClick(path: string): void {
    this.openFile.emit(path);
  }

  protected onRowDragStart(event: DragEvent, row: TreeRow): void {
    setWorkspaceDragData(event.dataTransfer, {
      path: row.path,
      kind: row.kind,
      cwd: this.cwd(),
    });
    this.draggingKey.set(row.key);
  }

  protected onMatchDragStart(event: DragEvent, path: string): void {
    setWorkspaceDragData(event.dataTransfer, {
      path,
      kind: 'file',
      cwd: this.cwd(),
    });
    this.draggingKey.set(`match:${path}`);
  }

  protected onDragEnd(): void {
    this.draggingKey.set(null);
  }

  protected indentPx(depth: number): number {
    return 10 + depth * 12;
  }

  private resetForCwd(cwd: string | undefined): void {
    this.dirCache.set(new Map());
    this.rootError.set(undefined);
    this.changesOnly.set(false);
    if (!cwd) {
      this.expandedDirs.set(new Set());
      return;
    }
    const restored = this.readExpanded(cwd);
    this.expandedDirs.set(restored);
    void this.loadDir(cwd, '', true);
    void this.workspaceTabs.refreshWorkspaceGitStatus(cwd, {
      ensureRepos: true,
    });
    void this.workspaceTabs.refreshFilesIndex(cwd);
    for (const dir of restored) {
      void this.loadDir(cwd, dir, false);
    }
  }

  private async loadDir(
    cwd: string,
    path: string,
    isRoot: boolean,
  ): Promise<void> {
    if (isRoot) {
      this.loadingRoot.set(true);
      this.rootError.set(undefined);
    } else {
      this.loadingDirs.update((prev) => new Set(prev).add(path));
    }
    try {
      const listing = await this.api.listDir(cwd, path);
      if (this.cwd() !== cwd) return;
      this.dirCache.update((prev) => {
        const next = new Map(prev);
        next.set(path, listing.entries);
        return next;
      });
    } catch (error) {
      if (isRoot && this.cwd() === cwd) {
        this.rootError.set(
          extractApiErrorMessage(error, 'Failed to list directory'),
        );
      }
    } finally {
      if (isRoot) {
        this.loadingRoot.set(false);
      } else {
        this.loadingDirs.update((prev) => {
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
      }
    }
  }

  private readExpanded(cwd: string): Set<string> {
    const parsed = readStorageJson<unknown>(
      `${EXPANDED_STORAGE_PREFIX}${cwd}`,
      [],
    );
    return Array.isArray(parsed)
      ? new Set(parsed.filter((v): v is string => typeof v === 'string'))
      : new Set();
  }

  private persistExpanded(cwd: string, set: ReadonlySet<string>): void {
    writeStorageJson(`${EXPANDED_STORAGE_PREFIX}${cwd}`, [...set]);
  }
}
