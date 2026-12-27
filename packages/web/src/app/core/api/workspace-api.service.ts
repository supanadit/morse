import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  GitBranches,
  GitCommitFiles,
  GitLog,
  GitMutationResult,
  GitRepos,
  GitStatus,
  GitSync,
  GitSyncMutationResult,
  GitWorktreeAddRequest,
  GitWorktreeLockRequest,
  GitWorktreePathRequest,
  GitWorktreeRemoveRequest,
  GitWorktrees,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceFilesListing,
  WorkspaceGitDiff,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
} from '@morse/protocol';
import { firstValueFrom } from 'rxjs';
import { HostTransportService } from '@core/host/host-transport.service';

/**
 * Thin HTTP client for workspace filesystem and git endpoints exposed by
 * the browser host server.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceApiService {
  private readonly http = inject(HttpClient);
  private readonly transport = inject(HostTransportService);

  listDir(cwd: string, path = ''): Promise<WorkspaceDirListing> {
    let params = new HttpParams().set('cwd', cwd);
    if (path) {
      params = params.set('path', path);
    }
    return firstValueFrom(
      this.http.get<WorkspaceDirListing>('/api/workspace/list-dir', { params }),
    );
  }

  listFiles(cwd: string, fresh = false): Promise<WorkspaceFilesListing> {
    let params = new HttpParams().set('cwd', cwd);
    if (fresh) {
      params = params.set('fresh', '1');
    }
    return this.transport.get<WorkspaceFilesListing>(
      '/api/workspace/files',
      'workspace/files',
      { cwd, ...(fresh ? { fresh: true } : {}) },
      params,
    );
  }

  readFile(cwd: string, path: string): Promise<WorkspaceFilePreview> {
    const params = new HttpParams().set('cwd', cwd).set('path', path);
    return firstValueFrom(
      this.http.get<WorkspaceFilePreview>('/api/workspace/file', { params }),
    );
  }

  rawImageUrl(cwd: string, path: string, cacheBust?: number): string {
    const params = new URLSearchParams({ cwd, path });
    if (cacheBust !== undefined && cacheBust > 0) {
      params.set('v', String(cacheBust));
    }
    return `/api/workspace/file-raw?${params.toString()}`;
  }

  searchText(
    request: WorkspaceSearchRequest,
  ): Promise<WorkspaceSearchResponse> {
    return firstValueFrom(
      this.http.post<WorkspaceSearchResponse>('/api/workspace/search', request),
    );
  }

  gitStatus(cwd: string): Promise<GitStatus> {
    const params = new HttpParams().set('cwd', cwd);
    return firstValueFrom(
      this.http.get<GitStatus>('/api/workspace/git-status', { params }),
    );
  }

  gitRepos(cwd: string): Promise<GitRepos> {
    const params = new HttpParams().set('cwd', cwd);
    return firstValueFrom(
      this.http.get<GitRepos>('/api/workspace/git-repos', { params }),
    );
  }

  gitDiff(cwd: string, path: string, commit?: string): Promise<WorkspaceGitDiff> {
    let params = new HttpParams().set('cwd', cwd).set('path', path);
    if (commit) {
      params = params.set('commit', commit);
    }
    return firstValueFrom(
      this.http.get<WorkspaceGitDiff>('/api/workspace/git-diff', { params }),
    );
  }

  gitBranches(cwd: string): Promise<GitBranches> {
    const params = new HttpParams().set('cwd', cwd);
    return firstValueFrom(
      this.http.get<GitBranches>('/api/workspace/git-branches', { params }),
    );
  }

  gitSync(cwd: string): Promise<GitSync> {
    const params = new HttpParams().set('cwd', cwd);
    return firstValueFrom(
      this.http.get<GitSync>('/api/workspace/git-sync', { params }),
    );
  }

  gitLog(
    cwd: string,
    options?: { ref?: string; max?: number; skip?: number },
  ): Promise<GitLog> {
    let params = new HttpParams().set('cwd', cwd);
    if (options?.ref) {
      params = params.set('ref', options.ref);
    }
    if (options?.max !== undefined) {
      params = params.set('max', String(options.max));
    }
    if (options?.skip !== undefined) {
      params = params.set('skip', String(options.skip));
    }
    return firstValueFrom(
      this.http.get<GitLog>('/api/workspace/git-log', { params }),
    );
  }

  gitCommitFiles(cwd: string, hash: string): Promise<GitCommitFiles> {
    const params = new HttpParams().set('cwd', cwd).set('hash', hash);
    return firstValueFrom(
      this.http.get<GitCommitFiles>('/api/workspace/git-commit-files', {
        params,
      }),
    );
  }

  gitStage(cwd: string, paths: readonly string[]): Promise<GitStatus> {
    return firstValueFrom(
      this.http.post<GitStatus>('/api/workspace/git-stage', { cwd, paths }),
    );
  }

  gitUnstage(cwd: string, paths: readonly string[]): Promise<GitStatus> {
    return firstValueFrom(
      this.http.post<GitStatus>('/api/workspace/git-unstage', { cwd, paths }),
    );
  }

  gitCommit(
    cwd: string,
    message: string,
    amend = false,
  ): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>('/api/workspace/git-commit', {
        cwd,
        message,
        amend,
      }),
    );
  }

  gitCheckout(
    cwd: string,
    branch: string,
    create = false,
  ): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>('/api/workspace/git-checkout', {
        cwd,
        branch,
        create,
      }),
    );
  }

  gitPull(cwd: string): Promise<GitSyncMutationResult> {
    return firstValueFrom(
      this.http.post<GitSyncMutationResult>('/api/workspace/git-pull', { cwd }),
    );
  }

  gitPush(cwd: string): Promise<GitSyncMutationResult> {
    return firstValueFrom(
      this.http.post<GitSyncMutationResult>('/api/workspace/git-push', { cwd }),
    );
  }

  gitWorktrees(cwd: string): Promise<GitWorktrees> {
    const params = new HttpParams().set('cwd', cwd);
    return firstValueFrom(
      this.http.get<GitWorktrees>('/api/workspace/git-worktrees', { params }),
    );
  }

  gitWorktreeAdd(request: GitWorktreeAddRequest): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>(
        '/api/workspace/git-worktree-add',
        request,
      ),
    );
  }

  gitWorktreeRemove(
    request: GitWorktreeRemoveRequest,
  ): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>(
        '/api/workspace/git-worktree-remove',
        request,
      ),
    );
  }

  gitWorktreeLock(request: GitWorktreeLockRequest): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>(
        '/api/workspace/git-worktree-lock',
        request,
      ),
    );
  }

  gitWorktreeUnlock(
    request: GitWorktreePathRequest,
  ): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>(
        '/api/workspace/git-worktree-unlock',
        request,
      ),
    );
  }

  gitWorktreePrune(cwd: string): Promise<GitMutationResult> {
    return firstValueFrom(
      this.http.post<GitMutationResult>('/api/workspace/git-worktree-prune', {
        cwd,
      }),
    );
  }
}
