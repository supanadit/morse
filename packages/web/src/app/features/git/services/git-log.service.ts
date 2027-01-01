import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { GitBranches, GitCommit, GitFileStatus } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import {
  WorkspaceChangesService,
  workspaceChangeMatches,
} from '@features/workspace/services/workspace-changes.service';

export interface CommitFilesState {
  readonly loading: boolean;
  readonly files: readonly GitFileStatus[];
  readonly error?: string;
}

const PAGE_SIZE = 150;
const EMPTY_FILES: CommitFilesState = { loading: false, files: [] };

/**
 * Signal store for the OpenIDEA-style bottom Git Log panel.
 * Manages branch/tag tree scoping (`HEAD`, `--all`, or specific ref), paginated
 * commit history, client-side text/hash/author filtering, and cached changed
 * files per selected commit.
 */
@Injectable({ providedIn: 'root' })
export class GitLogService {
  private readonly api = inject(WorkspaceApiService);
  private readonly workspaceChanges = inject(WorkspaceChangesService);

  private readonly cwdState = signal<string | undefined>(undefined);
  private readonly isRepoState = signal(true);
  private readonly branchState = signal<string | undefined>(undefined);
  private readonly branchesState = signal<GitBranches | null>(null);
  private readonly activeRefState = signal<string>('HEAD');
  private readonly commitsState = signal<readonly GitCommit[]>([]);
  private readonly hasMoreState = signal(false);
  private readonly loadingState = signal(false);
  private readonly loadingMoreState = signal(false);
  private readonly errorState = signal<string | null>(null);
  private readonly selectedHashState = signal<string | null>(null);
  private readonly commitFilesCache = signal<
    ReadonlyMap<string, CommitFilesState>
  >(new Map());

  private loadSeq = 0;
  private quietInFlight = false;
  private quietDirty = false;

  constructor() {
    effect(() => {
      const seq = this.workspaceChanges.seq();
      if (seq === 0) return;
      const event = this.workspaceChanges.latest();
      if (!event) return;
      untracked(() => {
        if (workspaceChangeMatches(event, this.cwdState(), 'git-history')) {
          void this.refreshQuiet();
        }
      });
    });
  }

  readonly cwd = this.cwdState.asReadonly();
  readonly isRepo = this.isRepoState.asReadonly();
  readonly currentBranch = this.branchState.asReadonly();
  readonly branches = this.branchesState.asReadonly();
  readonly activeRef = this.activeRefState.asReadonly();
  readonly commits = this.commitsState.asReadonly();
  readonly hasMore = this.hasMoreState.asReadonly();
  readonly loading = this.loadingState.asReadonly();
  readonly loadingMore = this.loadingMoreState.asReadonly();
  readonly error = this.errorState.asReadonly();
  readonly selectedHash = this.selectedHashState.asReadonly();

  readonly selectedCommit = computed<GitCommit | undefined>(() => {
    const hash = this.selectedHashState();
    if (!hash) return undefined;
    return this.commitsState().find((c) => c.hash === hash);
  });

  readonly selectedCommitFiles = computed<CommitFilesState>(() => {
    const hash = this.selectedHashState();
    if (!hash) return EMPTY_FILES;
    return this.commitFilesCache().get(hash) ?? EMPTY_FILES;
  });

  readonly authors = computed<readonly string[]>(() => {
    const set = new Set<string>();
    for (const c of this.commitsState()) {
      if (c.author) set.add(c.author);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  });

  async setCwd(cwd: string | undefined): Promise<void> {
    if (cwd === this.cwdState() && this.commitsState().length > 0) {
      return;
    }
    this.cwdState.set(cwd);
    this.activeRefState.set('HEAD');
    this.selectedHashState.set(null);
    this.commitFilesCache.set(new Map());
    if (!cwd) {
      this.commitsState.set([]);
      this.branchesState.set(null);
      this.isRepoState.set(false);
      this.hasMoreState.set(false);
      this.errorState.set(null);
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const cwd = this.cwdState();
    if (!cwd) return;
    const seq = ++this.loadSeq;
    const ref = this.activeRefState();
    this.loadingState.set(true);
    this.errorState.set(null);

    try {
      const [log, branches] = await Promise.all([
        this.api.gitLog(cwd, {
          ref: ref === 'HEAD' ? undefined : ref,
          max: PAGE_SIZE,
          skip: 0,
        }),
        this.api.gitBranches(cwd),
      ]);
      if (seq !== this.loadSeq) return;
      this.isRepoState.set(log.isRepo);
      this.branchState.set(log.branch ?? branches.current);
      this.branchesState.set(branches);
      this.commitsState.set(log.commits);
      this.hasMoreState.set(Boolean(log.hasMore));
      this.commitFilesCache.set(new Map());

      const prevSelected = this.selectedHashState();
      if (prevSelected && log.commits.some((c) => c.hash === prevSelected)) {
        void this.loadCommitFiles(prevSelected);
      } else if (log.commits.length > 0) {
        const first = log.commits[0]!.hash;
        this.selectedHashState.set(first);
        void this.loadCommitFiles(first);
      } else {
        this.selectedHashState.set(null);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorState.set(
        err instanceof Error ? err.message : 'Failed to load git log.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.loadingState.set(false);
      }
    }
  }

  /**
   * Quietly reload the first page of commits and branches when git history
   * changes underneath, preserving selection and skipping the spinner.
   */
  async refreshQuiet(): Promise<void> {
    if (!this.cwdState()) return;
    if (this.quietInFlight) {
      this.quietDirty = true;
      return;
    }
    this.quietInFlight = true;
    try {
      do {
        this.quietDirty = false;
        const cwd = this.cwdState();
        if (!cwd) return;
        const seq = this.loadSeq;
        const ref = this.activeRefState();
        const [log, branches] = await Promise.all([
          this.api.gitLog(cwd, {
            ref: ref === 'HEAD' ? undefined : ref,
            max: PAGE_SIZE,
            skip: 0,
          }),
          this.api.gitBranches(cwd),
        ]);
        if (seq !== this.loadSeq || this.cwdState() !== cwd) return;
        this.isRepoState.set(log.isRepo);
        this.branchState.set(log.branch ?? branches.current);
        this.branchesState.set(branches);
        this.commitsState.set(log.commits);
        this.hasMoreState.set(Boolean(log.hasMore));
        this.commitFilesCache.set(new Map());

        const prevSelected = this.selectedHashState();
        if (prevSelected && log.commits.some((c) => c.hash === prevSelected)) {
          void this.loadCommitFiles(prevSelected);
        } else if (log.commits.length > 0) {
          const first = log.commits[0]!.hash;
          this.selectedHashState.set(first);
          void this.loadCommitFiles(first);
        } else {
          this.selectedHashState.set(null);
        }
      } while (this.quietDirty);
    } catch {
      // Quiet background refresh keeps existing view on transient errors.
    } finally {
      this.quietInFlight = false;
    }
  }

  async selectRef(ref: string): Promise<void> {
    const next = ref.trim() || 'HEAD';
    if (next === this.activeRefState() && this.commitsState().length > 0) {
      return;
    }
    this.activeRefState.set(next);
    await this.refresh();
  }

  async loadMore(): Promise<void> {
    const cwd = this.cwdState();
    if (!cwd || this.loadingState() || this.loadingMoreState() || !this.hasMoreState()) {
      return;
    }
    const seq = this.loadSeq;
    const ref = this.activeRefState();
    const skip = this.commitsState().length;
    this.loadingMoreState.set(true);

    try {
      const page = await this.api.gitLog(cwd, {
        ref: ref === 'HEAD' ? undefined : ref,
        max: PAGE_SIZE,
        skip,
      });
      if (seq !== this.loadSeq) return;
      const existing = new Set(this.commitsState().map((c) => c.hash));
      const appended = page.commits.filter((c) => !existing.has(c.hash));
      this.commitsState.update((prev) => [...prev, ...appended]);
      this.hasMoreState.set(Boolean(page.hasMore) && appended.length > 0);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorState.set(
        err instanceof Error ? err.message : 'Failed to load older commits.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.loadingMoreState.set(false);
      }
    }
  }

  selectCommit(hash: string | null): void {
    this.selectedHashState.set(hash);
    if (hash) {
      void this.loadCommitFiles(hash);
    }
  }

  private async loadCommitFiles(hash: string): Promise<void> {
    const cwd = this.cwdState();
    if (!cwd) return;
    const cached = this.commitFilesCache().get(hash);
    if (cached && (cached.loading || !cached.error)) {
      return;
    }
    this.setCommitFiles(hash, { loading: true, files: [] });
    try {
      const res = await this.api.gitCommitFiles(cwd, hash);
      if (this.cwdState() !== cwd) return;
      this.setCommitFiles(hash, { loading: false, files: res.files });
    } catch (err) {
      if (this.cwdState() !== cwd) return;
      this.setCommitFiles(hash, {
        loading: false,
        files: [],
        error:
          err instanceof Error ? err.message : 'Failed to read commit files.',
      });
    }
  }

  private setCommitFiles(hash: string, state: CommitFilesState): void {
    this.commitFilesCache.update((prev) => {
      const next = new Map(prev);
      next.set(hash, state);
      return next;
    });
  }
}
