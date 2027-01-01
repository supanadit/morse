import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { GitBranches, GitStatus, GitSync } from '@morse/protocol';
import { extractApiErrorMessage } from '@core/utils/api-error';
import {
  partitionGitChanges,
  type GitChangeGroup,
  type GitChangeItem,
} from '@shared/domain/git-status';
import { GitLogService } from './git-log.service';
import { GitReposService } from './git-repos.service';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import {
  WorkspaceChangesService,
  workspaceChangeMatches,
} from '@features/workspace/services/workspace-changes.service';

const EMPTY_BRANCHES: GitBranches = {
  isRepo: false,
  local: [],
  remote: [],
  tags: [],
};

const EMPTY_SYNC: GitSync = {
  isRepo: false,
  ahead: 0,
  behind: 0,
};

/**
 * Signal-based store for the right Git sidebar: working-tree status, staged vs
 * unstaged lists, commit draft, branch switching/creation, and upstream sync.
 */
@Injectable({ providedIn: 'root' })
export class GitPanelService {
  private readonly api = inject(WorkspaceApiService);
  private readonly workspaceTabs = inject(WorkspaceTabsService);
  private readonly gitLog = inject(GitLogService);
  private readonly gitRepos = inject(GitReposService);
  private readonly workspaceChanges = inject(WorkspaceChangesService);

  readonly cwd = signal<string | undefined>(undefined);
  readonly status = signal<GitStatus | undefined>(undefined);
  readonly sync = signal<GitSync>(EMPTY_SYNC);
  readonly branches = signal<GitBranches>(EMPTY_BRANCHES);
  readonly loading = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly syncing = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);

  readonly filter = signal('');
  readonly amend = signal(false);
  readonly stagedCollapsed = signal(false);
  readonly unstagedCollapsed = signal(false);

  private readonly draftMessages = signal<ReadonlyMap<string, string>>(new Map());
  private loadSeq = 0;
  private quietInFlight = false;
  private quietDirty = false;
  private quietIncludeMeta = false;

  constructor() {
    effect(() => {
      const seq = this.workspaceChanges.seq();
      if (seq === 0) return;
      const event = this.workspaceChanges.latest();
      if (!event) return;
      untracked(() => {
        if (workspaceChangeMatches(event, this.cwd(), 'git-status')) {
          void this.refreshQuiet(event.scopes.includes('git-history'));
        }
      });
    });
  }

  readonly isRepo = computed(() => this.status()?.isRepo === true);

  readonly currentBranch = computed(
    () =>
      this.status()?.branch ??
      this.branches().current ??
      this.sync().branch ??
      undefined,
  );

  readonly commitMessage = computed(() => {
    const dir = this.cwd();
    return dir ? (this.draftMessages().get(dir) ?? '') : '';
  });

  readonly allChanges = computed(() =>
    partitionGitChanges(this.status()?.files ?? [], ''),
  );

  readonly filteredChanges = computed(() =>
    partitionGitChanges(this.status()?.files ?? [], this.filter()),
  );

  readonly stagedCount = computed(() => this.allChanges().staged.length);
  readonly unstagedCount = computed(() => this.allChanges().unstaged.length);
  readonly totalChangeCount = computed(() => this.status()?.files.length ?? 0);

  readonly changeGroups = computed<GitChangeGroup[]>(() => {
    const { staged, unstaged } = this.filteredChanges();
    const groups: GitChangeGroup[] = [];
    if (staged.length > 0) {
      groups.push({ id: 'staged', label: 'Staged Changes', rows: staged });
    }
    if (unstaged.length > 0) {
      groups.push({ id: 'unstaged', label: 'Changes', rows: unstaged });
    }
    return groups;
  });

  readonly canCommit = computed(() => {
    if (!this.isRepo() || this.busy()) return false;
    const hasMessage = this.commitMessage().trim().length > 0;
    if (this.amend()) {
      return true;
    }
    return hasMessage && this.stagedCount() > 0;
  });

  setCommitMessage(value: string): void {
    const dir = this.cwd();
    if (!dir) return;
    this.draftMessages.update((prev) => {
      const next = new Map(prev);
      next.set(dir, value);
      return next;
    });
    if (this.error()) this.error.set(null);
  }

  setAmend(value: boolean): void {
    this.amend.set(value);
    if (this.error()) this.error.set(null);
  }

  setFilter(value: string): void {
    this.filter.set(value);
  }

  toggleGroupCollapsed(id: 'staged' | 'unstaged'): void {
    if (id === 'staged') {
      this.stagedCollapsed.update((v) => !v);
    } else {
      this.unstagedCollapsed.update((v) => !v);
    }
  }

  clearFeedback(): void {
    this.error.set(null);
    this.notice.set(null);
  }

  /** Load or switch the active workspace `cwd`. */
  async load(cwd: string | undefined): Promise<void> {
    const normalized = cwd?.trim() || undefined;
    const changed = this.cwd() !== normalized;
    this.cwd.set(normalized);
    if (!normalized) {
      this.status.set(undefined);
      this.sync.set(EMPTY_SYNC);
      this.branches.set(EMPTY_BRANCHES);
      this.loaded.set(false);
      this.error.set(null);
      this.notice.set(null);
      return;
    }
    if (changed) {
      this.loaded.set(false);
      this.error.set(null);
      this.notice.set(null);
    }
    await this.refresh();
  }

  /** Reload status, sync state, and branches for the current `cwd`. */
  async refresh(): Promise<void> {
    const dir = this.cwd();
    if (!dir) return;
    const seq = ++this.loadSeq;
    this.loading.set(true);
    try {
      const [status, sync, branches] = await Promise.all([
        this.api.gitStatus(dir),
        this.api.gitSync(dir),
        this.api.gitBranches(dir),
      ]);
      if (seq !== this.loadSeq || this.cwd() !== dir) return;
      this.status.set(status);
      this.sync.set(sync);
      this.branches.set(branches);
      this.workspaceTabs.setGitStatus(dir, status);
      this.gitRepos.updateRepoMeta(dir, {
        branch: status.branch ?? branches.current,
        changedCount: status.files.length,
      });
      this.loaded.set(true);
      this.error.set(null);
    } catch (err) {
      if (seq !== this.loadSeq || this.cwd() !== dir) return;
      this.error.set(this.formatError(err));
    } finally {
      if (seq === this.loadSeq) {
        this.loading.set(false);
      }
    }
  }

  /**
   * Quietly refresh working-tree status (and sync/branches when git history
   * changed) without flashing the loading spinner. Coalesces overlapping calls.
   */
  async refreshQuiet(includeMeta = false): Promise<void> {
    const dir = this.cwd();
    if (!dir) return;
    if (this.quietInFlight) {
      this.quietDirty = true;
      this.quietIncludeMeta = this.quietIncludeMeta || includeMeta;
      return;
    }
    this.quietInFlight = true;
    let nextMeta = includeMeta;
    try {
      do {
        this.quietDirty = false;
        const withMeta = nextMeta;
        this.quietIncludeMeta = false;
        const currentDir = this.cwd();
        if (!currentDir) return;
        const seq = this.loadSeq;
        if (withMeta) {
          const [status, sync, branches] = await Promise.all([
            this.api.gitStatus(currentDir),
            this.api.gitSync(currentDir),
            this.api.gitBranches(currentDir),
          ]);
          if (seq !== this.loadSeq || this.cwd() !== currentDir) return;
          this.status.set(status);
          this.sync.set(sync);
          this.branches.set(branches);
          this.workspaceTabs.setGitStatus(currentDir, status);
          this.gitRepos.updateRepoMeta(currentDir, {
            branch: status.branch ?? branches.current,
            changedCount: status.files.length,
          });
          this.loaded.set(true);
        } else {
          const status = await this.api.gitStatus(currentDir);
          if (seq !== this.loadSeq || this.cwd() !== currentDir) return;
          this.status.set(status);
          this.workspaceTabs.setGitStatus(currentDir, status);
          this.gitRepos.updateRepoMeta(currentDir, {
            branch: status.branch ?? this.branches().current,
            changedCount: status.files.length,
          });
          this.loaded.set(true);
        }
        nextMeta = this.quietIncludeMeta;
      } while (this.quietDirty);
    } catch {
      // Quiet background refresh keeps existing view on transient errors.
    } finally {
      this.quietInFlight = false;
    }
  }

  async refreshBranches(): Promise<void> {
    const dir = this.cwd();
    if (!dir) return;
    try {
      const branches = await this.api.gitBranches(dir);
      if (this.cwd() === dir) {
        this.branches.set(branches);
      }
    } catch (err) {
      if (this.cwd() === dir) {
        this.error.set(this.formatError(err));
      }
    }
  }

  async stage(paths: readonly string[]): Promise<void> {
    const dir = this.cwd();
    if (!dir || paths.length === 0 || this.busy()) return;
    this.busy.set(true);
    this.clearFeedback();
    try {
      const status = await this.api.gitStage(dir, paths);
      if (this.cwd() !== dir) return;
      this.status.set(status);
      this.workspaceTabs.setGitStatus(dir, status);
      this.gitRepos.updateRepoMeta(dir, {
        branch: status.branch,
        changedCount: status.files.length,
      });
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
    } finally {
      this.busy.set(false);
    }
  }

  async unstage(paths: readonly string[]): Promise<void> {
    const dir = this.cwd();
    if (!dir || paths.length === 0 || this.busy()) return;
    this.busy.set(true);
    this.clearFeedback();
    try {
      const status = await this.api.gitUnstage(dir, paths);
      if (this.cwd() !== dir) return;
      this.status.set(status);
      this.workspaceTabs.setGitStatus(dir, status);
      this.gitRepos.updateRepoMeta(dir, {
        branch: status.branch,
        changedCount: status.files.length,
      });
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
    } finally {
      this.busy.set(false);
    }
  }

  async stageAll(rows?: readonly GitChangeItem[]): Promise<void> {
    const list = rows ?? this.allChanges().unstaged;
    await this.stage(list.map((item) => item.path));
  }

  async unstageAll(rows?: readonly GitChangeItem[]): Promise<void> {
    const list = rows ?? this.allChanges().staged;
    await this.unstage(list.map((item) => item.path));
  }

  async commit(): Promise<boolean> {
    const dir = this.cwd();
    if (!dir || this.busy()) return false;
    const message = this.commitMessage().trim();
    const amend = this.amend();
    if (message.length === 0 && !amend) {
      this.error.set('Enter a commit message first.');
      return false;
    }
    this.busy.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitCommit(dir, message, amend);
      if (this.cwd() !== dir) return result.ok;
      if (!result.ok) {
        this.error.set(result.message ?? 'Commit failed.');
        return false;
      }
      this.setCommitMessage('');
      this.amend.set(false);
      this.notice.set(amend ? 'Amended last commit.' : 'Committed changes.');
      await Promise.all([
        this.refresh(),
        this.workspaceTabs.reloadTabsForCwd(dir),
        this.gitLog.cwd() === dir ? this.gitLog.refresh() : Promise.resolve(),
      ]);
      return true;
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async checkout(branch: string, create = false): Promise<boolean> {
    const dir = this.cwd();
    const target = branch.trim();
    if (!dir || !target || this.busy()) return false;
    this.busy.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitCheckout(dir, target, create);
      if (this.cwd() !== dir) return result.ok;
      if (!result.ok) {
        this.error.set(result.message ?? 'Failed to switch branch.');
        return false;
      }
      this.notice.set(
        create ? `Created and switched to ${target}.` : `Switched to ${target}.`,
      );
      await Promise.all([
        this.refresh(),
        this.workspaceTabs.refreshFilesIndex(dir),
        this.workspaceTabs.reloadTabsForCwd(dir),
        this.gitLog.cwd() === dir ? this.gitLog.refresh() : Promise.resolve(),
      ]);
      return true;
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async pull(): Promise<boolean> {
    const dir = this.cwd();
    if (!dir || this.syncing() || this.busy()) return false;
    this.syncing.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitPull(dir);
      if (this.cwd() !== dir) return result.ok;
      this.sync.set(result.sync);
      if (!result.ok) {
        this.error.set(result.message ?? 'Pull failed.');
        return false;
      }
      this.notice.set('Pulled latest changes.');
      await Promise.all([
        this.refresh(),
        this.workspaceTabs.refreshFilesIndex(dir),
        this.workspaceTabs.reloadTabsForCwd(dir),
        this.gitLog.cwd() === dir ? this.gitLog.refresh() : Promise.resolve(),
      ]);
      return true;
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
      return false;
    } finally {
      this.syncing.set(false);
    }
  }

  async push(): Promise<boolean> {
    const dir = this.cwd();
    if (!dir || this.syncing() || this.busy()) return false;
    this.syncing.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitPush(dir);
      if (this.cwd() !== dir) return result.ok;
      this.sync.set(result.sync);
      if (!result.ok) {
        this.error.set(result.message ?? 'Push failed.');
        return false;
      }
      this.notice.set('Pushed commits to upstream.');
      await this.refresh();
      return true;
    } catch (err) {
      if (this.cwd() === dir) this.error.set(this.formatError(err));
      return false;
    } finally {
      this.syncing.set(false);
    }
  }

  private formatError(err: unknown): string {
    return extractApiErrorMessage(err, String(err));
  }
}
