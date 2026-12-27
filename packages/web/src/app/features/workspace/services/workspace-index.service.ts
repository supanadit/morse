import { Injectable, inject, signal } from '@angular/core';
import type { GitStatus } from '@morse/protocol';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { statusByPath, type ChangeKind } from '@shared/domain/git-status';

/**
 * Caches per-workspace git status and file index lookups fetched from the
 * workspace API, independent of open file-tab state.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceIndexService {
  private readonly api = inject(WorkspaceApiService);
  private readonly gitStatusMap = signal<ReadonlyMap<string, GitStatus>>(
    new Map(),
  );
  private readonly filesIndexMap = signal<
    ReadonlyMap<string, readonly string[]>
  >(new Map());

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
  }

  async fetchGitStatus(cwd: string): Promise<GitStatus | undefined> {
    if (!cwd) return undefined;
    try {
      return await this.api.gitStatus(cwd);
    } catch {
      return undefined;
    }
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
}
