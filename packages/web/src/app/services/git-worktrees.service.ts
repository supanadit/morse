import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  GitBranches,
  GitWorktreeAddRequest,
  GitWorktreeInfo,
} from '@morse/protocol';
import { GitLogService } from './git-log.service';
import { GitPanelService } from './git-panel.service';
import { WorkspaceApiService } from './workspace-api.service';

const EMPTY_BRANCHES: GitBranches = {
  isRepo: false,
  local: [],
  remote: [],
  tags: [],
};

/**
 * Signal-based store for the OpenIDEA-style Git Worktrees tab inside the
 * bottom Git drawer.
 */
@Injectable({ providedIn: 'root' })
export class GitWorktreesService {
  private readonly api = inject(WorkspaceApiService);
  private readonly gitPanel = inject(GitPanelService);
  private readonly gitLog = inject(GitLogService);

  private readonly cwdState = signal<string | undefined>(undefined);
  private readonly isRepoState = signal(true);
  private readonly worktreesState = signal<readonly GitWorktreeInfo[]>([]);
  private readonly branchesState = signal<GitBranches>(EMPTY_BRANCHES);
  private readonly selectedPathState = signal<string | null>(null);
  private readonly loadingState = signal(false);
  private readonly busyState = signal(false);
  private readonly errorState = signal<string | null>(null);
  private readonly noticeState = signal<string | null>(null);

  private loadSeq = 0;

  readonly cwd = this.cwdState.asReadonly();
  readonly isRepo = this.isRepoState.asReadonly();
  readonly worktrees = this.worktreesState.asReadonly();
  readonly branches = this.branchesState.asReadonly();
  readonly selectedPath = this.selectedPathState.asReadonly();
  readonly loading = this.loadingState.asReadonly();
  readonly busy = this.busyState.asReadonly();
  readonly error = this.errorState.asReadonly();
  readonly notice = this.noticeState.asReadonly();

  readonly selectedWorktree = computed<GitWorktreeInfo | undefined>(() => {
    const path = this.selectedPathState();
    const list = this.worktreesState();
    if (!path) return list.find((wt) => wt.current) ?? list[0];
    return (
      list.find((wt) => wt.path === path) ??
      list.find((wt) => wt.current) ??
      list[0]
    );
  });

  readonly hasPrunable = computed(() =>
    this.worktreesState().some((wt) => wt.prunable),
  );

  clearFeedback(): void {
    this.errorState.set(null);
    this.noticeState.set(null);
  }

  setNotice(message: string): void {
    this.errorState.set(null);
    this.noticeState.set(message);
  }

  selectWorktree(path: string): void {
    this.selectedPathState.set(path);
  }

  async setCwd(cwd: string | undefined): Promise<void> {
    const normalized = cwd?.trim() || undefined;
    if (
      normalized === this.cwdState() &&
      (this.worktreesState().length > 0 || !normalized)
    ) {
      return;
    }
    this.cwdState.set(normalized);
    this.selectedPathState.set(null);
    this.clearFeedback();
    if (!normalized) {
      this.worktreesState.set([]);
      this.branchesState.set(EMPTY_BRANCHES);
      this.isRepoState.set(false);
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const dir = this.cwdState();
    if (!dir) return;
    const seq = ++this.loadSeq;
    this.loadingState.set(true);
    try {
      const [wtRes, branchesRes] = await Promise.all([
        this.api.gitWorktrees(dir),
        this.api.gitBranches(dir),
      ]);
      if (seq !== this.loadSeq || this.cwdState() !== dir) return;
      this.isRepoState.set(wtRes.isRepo);
      this.worktreesState.set(wtRes.worktrees);
      this.branchesState.set(branchesRes);
      this.errorState.set(null);

      const prev = this.selectedPathState();
      if (!prev || !wtRes.worktrees.some((wt) => wt.path === prev)) {
        const current = wtRes.worktrees.find((wt) => wt.current);
        this.selectedPathState.set(
          current?.path ?? wtRes.worktrees[0]?.path ?? null,
        );
      }
    } catch (err) {
      if (seq !== this.loadSeq || this.cwdState() !== dir) return;
      this.errorState.set(this.formatError(err));
    } finally {
      if (seq === this.loadSeq) {
        this.loadingState.set(false);
      }
    }
  }

  async refreshBranches(): Promise<void> {
    const dir = this.cwdState();
    if (!dir) return;
    try {
      const branches = await this.api.gitBranches(dir);
      if (this.cwdState() === dir) {
        this.branchesState.set(branches);
      }
    } catch {
      // Non-fatal; existing branch list stays visible
    }
  }

  async add(
    request: Omit<GitWorktreeAddRequest, 'cwd'>,
  ): Promise<{ ok: boolean; message?: string }> {
    const dir = this.cwdState();
    if (!dir || this.busyState()) {
      return { ok: false, message: 'Another worktree operation is running.' };
    }
    this.busyState.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitWorktreeAdd({ ...request, cwd: dir });
      if (!result.ok) {
        const message = result.message ?? 'Failed to add worktree.';
        if (this.cwdState() === dir) this.errorState.set(message);
        return { ok: false, message };
      }
      if (this.cwdState() === dir) {
        this.noticeState.set(
          request.branch
            ? `Created worktree for ${request.branch}.`
            : 'Created worktree.',
        );
        await this.refresh();
        if (request.createBranch) {
          this.syncSiblingStores(dir);
        }
      }
      return { ok: true };
    } catch (err) {
      const message = this.formatError(err);
      if (this.cwdState() === dir) this.errorState.set(message);
      return { ok: false, message };
    } finally {
      this.busyState.set(false);
    }
  }

  async remove(
    targetPath: string,
    force = false,
  ): Promise<{ ok: boolean; message?: string }> {
    const dir = this.cwdState();
    if (!dir || this.busyState()) {
      return { ok: false, message: 'Another worktree operation is running.' };
    }
    this.busyState.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitWorktreeRemove({
        cwd: dir,
        path: targetPath,
        force,
      });
      if (!result.ok) {
        const message = result.message ?? 'Failed to remove worktree.';
        if (this.cwdState() === dir) this.errorState.set(message);
        return { ok: false, message };
      }
      if (this.cwdState() === dir) {
        this.noticeState.set('Removed worktree.');
        await this.refresh();
        this.syncSiblingStores(dir);
      }
      return { ok: true };
    } catch (err) {
      const message = this.formatError(err);
      if (this.cwdState() === dir) this.errorState.set(message);
      return { ok: false, message };
    } finally {
      this.busyState.set(false);
    }
  }

  async toggleLock(worktree: GitWorktreeInfo): Promise<boolean> {
    const dir = this.cwdState();
    if (!dir || this.busyState() || worktree.isMain) return false;
    this.busyState.set(true);
    this.clearFeedback();
    try {
      const result = worktree.locked
        ? await this.api.gitWorktreeUnlock({ cwd: dir, path: worktree.path })
        : await this.api.gitWorktreeLock({ cwd: dir, path: worktree.path });
      if (!result.ok) {
        if (this.cwdState() === dir) {
          this.errorState.set(
            result.message ??
              (worktree.locked
                ? 'Failed to unlock worktree.'
                : 'Failed to lock worktree.'),
          );
        }
        return false;
      }
      if (this.cwdState() === dir) {
        this.noticeState.set(
          worktree.locked
            ? `Unlocked ${worktree.name}.`
            : `Locked ${worktree.name}.`,
        );
        await this.refresh();
      }
      return true;
    } catch (err) {
      if (this.cwdState() === dir) this.errorState.set(this.formatError(err));
      return false;
    } finally {
      this.busyState.set(false);
    }
  }

  async prune(): Promise<boolean> {
    const dir = this.cwdState();
    if (!dir || this.busyState()) return false;
    this.busyState.set(true);
    this.clearFeedback();
    try {
      const result = await this.api.gitWorktreePrune(dir);
      if (!result.ok) {
        if (this.cwdState() === dir) {
          this.errorState.set(result.message ?? 'Failed to prune worktrees.');
        }
        return false;
      }
      if (this.cwdState() === dir) {
        this.noticeState.set(result.message ?? 'Pruned stale worktrees.');
        await this.refresh();
      }
      return true;
    } catch (err) {
      if (this.cwdState() === dir) this.errorState.set(this.formatError(err));
      return false;
    } finally {
      this.busyState.set(false);
    }
  }

  private syncSiblingStores(dir: string): void {
    if (this.gitPanel.cwd() === dir) {
      void this.gitPanel.refreshBranches();
    }
    if (this.gitLog.cwd() === dir) {
      void this.gitLog.refresh();
    }
  }

  private formatError(err: unknown): string {
    if (err && typeof err === 'object') {
      const candidate = err as { error?: { message?: string }; message?: string };
      if (typeof candidate.error?.message === 'string') {
        return candidate.error.message;
      }
      if (typeof candidate.message === 'string') {
        return candidate.message;
      }
    }
    return String(err);
  }
}
