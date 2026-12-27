import { createReadStream } from 'node:fs';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import type {
  DirectoryListing,
  GitBranches,
  GitCheckoutRequest,
  GitCommitFiles,
  GitCommitRequest,
  GitCwdRequest,
  GitLog,
  GitMutationResult,
  GitPathsRequest,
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
import {
  addGitWorktree,
  checkoutGitBranch,
  commitGit,
  getGitBranches,
  getGitCommitFiles,
  getGitDiff,
  getGitLog,
  getGitRepos,
  getGitStatus,
  getGitSync,
  getGitWorktrees,
  listWorkspaceDir,
  listWorkspaceFiles,
  lockGitWorktree,
  pruneGitWorktrees,
  pullGit,
  pushGit,
  readWorkspaceFile,
  removeGitWorktree,
  resolveWorkspaceImageFile,
  searchWorkspaceText,
  stageGitPaths,
  unlockGitWorktree,
  unstageGitPaths,
} from '@morse/runtime';
import { wrapRuntimeAsync } from '../runtime-errors.js';
import {
  InvalidDirectoryPathError,
  UnreadableDirectoryError,
  browseDirectory,
} from './directory-browser.js';

@Controller('api/workspace')
export class WorkspaceController {
  @Get('directories')
  async listDirectories(
    @Query('path') path?: string,
  ): Promise<DirectoryListing> {
    try {
      return await browseDirectory(path, {
        defaultPath: process.cwd(),
      });
    } catch (error) {
      if (error instanceof InvalidDirectoryPathError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof UnreadableDirectoryError) {
        throw new NotFoundException(error.message);
      }
      throw error;
    }
  }

  @Get('list-dir')
  listDir(
    @Query('cwd') cwd?: string,
    @Query('path') path?: string,
  ): Promise<WorkspaceDirListing> {
    return wrapRuntimeAsync(() =>
      listWorkspaceDir(cwd ?? process.cwd(), path ?? ''),
    );
  }

  @Get('files')
  listFiles(
    @Query('cwd') cwd?: string,
    @Query('fresh') fresh?: string,
  ): Promise<WorkspaceFilesListing> {
    return wrapRuntimeAsync(() =>
      listWorkspaceFiles(cwd ?? process.cwd(), {
        fresh: fresh === '1' || fresh === 'true',
      }),
    );
  }

  @Get('file')
  readFile(
    @Query('cwd') cwd?: string,
    @Query('path') path?: string,
  ): Promise<WorkspaceFilePreview> {
    return wrapRuntimeAsync(() =>
      readWorkspaceFile(cwd ?? process.cwd(), path ?? ''),
    );
  }

  @Get('file-raw')
  async readRawImage(
    @Query('cwd') cwd?: string,
    @Query('path') path?: string,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<StreamableFile> {
    const file = await wrapRuntimeAsync(() =>
      resolveWorkspaceImageFile(cwd ?? process.cwd(), path ?? ''),
    );
    res?.setHeader('Content-Type', file.mimeType);
    res?.setHeader('Content-Length', String(file.size));
    res?.setHeader('Cache-Control', 'no-store');
    res?.setHeader('X-Content-Type-Options', 'nosniff');
    res?.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    );
    return new StreamableFile(createReadStream(file.absolutePath));
  }

  @Post('search')
  @HttpCode(HttpStatus.OK)
  search(@Body() dto: WorkspaceSearchRequest): Promise<WorkspaceSearchResponse> {
    return wrapRuntimeAsync(() =>
      searchWorkspaceText({
        ...dto,
        cwd: dto?.cwd ?? process.cwd(),
      }),
    );
  }

  @Get('git-status')
  gitStatus(@Query('cwd') cwd?: string): Promise<GitStatus> {
    return wrapRuntimeAsync(() => getGitStatus(cwd ?? process.cwd()));
  }

  @Get('git-repos')
  gitRepos(@Query('cwd') cwd?: string): Promise<GitRepos> {
    return wrapRuntimeAsync(() => getGitRepos(cwd ?? process.cwd()));
  }

  @Get('git-diff')
  gitDiff(
    @Query('cwd') cwd?: string,
    @Query('path') path?: string,
    @Query('commit') commit?: string,
  ): Promise<WorkspaceGitDiff> {
    return wrapRuntimeAsync(() =>
      getGitDiff(cwd ?? process.cwd(), path ?? '', commit),
    );
  }

  @Get('git-branches')
  gitBranches(@Query('cwd') cwd?: string): Promise<GitBranches> {
    return wrapRuntimeAsync(() => getGitBranches(cwd ?? process.cwd()));
  }

  @Get('git-sync')
  gitSync(@Query('cwd') cwd?: string): Promise<GitSync> {
    return wrapRuntimeAsync(() => getGitSync(cwd ?? process.cwd()));
  }

  @Get('git-log')
  gitLog(
    @Query('cwd') cwd?: string,
    @Query('ref') ref?: string,
    @Query('max') max?: string,
    @Query('skip') skip?: string,
  ): Promise<GitLog> {
    const parsedMax = max !== undefined ? Number(max) : undefined;
    const parsedSkip = skip !== undefined ? Number(skip) : undefined;
    return wrapRuntimeAsync(() =>
      getGitLog(cwd ?? process.cwd(), {
        ref,
        max: Number.isFinite(parsedMax) ? parsedMax : undefined,
        skip: Number.isFinite(parsedSkip) ? parsedSkip : undefined,
      }),
    );
  }

  @Get('git-commit-files')
  gitCommitFiles(
    @Query('cwd') cwd?: string,
    @Query('hash') hash?: string,
  ): Promise<GitCommitFiles> {
    return wrapRuntimeAsync(() =>
      getGitCommitFiles(cwd ?? process.cwd(), hash ?? ''),
    );
  }

  @Post('git-stage')
  @HttpCode(HttpStatus.OK)
  gitStage(@Body() dto: GitPathsRequest): Promise<GitStatus> {
    return wrapRuntimeAsync(() =>
      stageGitPaths(dto?.cwd ?? process.cwd(), dto?.paths ?? []),
    );
  }

  @Post('git-unstage')
  @HttpCode(HttpStatus.OK)
  gitUnstage(@Body() dto: GitPathsRequest): Promise<GitStatus> {
    return wrapRuntimeAsync(() =>
      unstageGitPaths(dto?.cwd ?? process.cwd(), dto?.paths ?? []),
    );
  }

  @Post('git-commit')
  @HttpCode(HttpStatus.OK)
  gitCommit(@Body() dto: GitCommitRequest): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      commitGit(dto?.cwd ?? process.cwd(), dto?.message ?? '', Boolean(dto?.amend)),
    );
  }

  @Post('git-checkout')
  @HttpCode(HttpStatus.OK)
  gitCheckout(@Body() dto: GitCheckoutRequest): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      checkoutGitBranch(
        dto?.cwd ?? process.cwd(),
        dto?.branch ?? '',
        Boolean(dto?.create),
      ),
    );
  }

  @Post('git-pull')
  @HttpCode(HttpStatus.OK)
  gitPull(@Body() dto: GitCwdRequest): Promise<GitSyncMutationResult> {
    return wrapRuntimeAsync(() => pullGit(dto?.cwd ?? process.cwd()));
  }

  @Post('git-push')
  @HttpCode(HttpStatus.OK)
  gitPush(@Body() dto: GitCwdRequest): Promise<GitSyncMutationResult> {
    return wrapRuntimeAsync(() => pushGit(dto?.cwd ?? process.cwd()));
  }

  @Get('git-worktrees')
  gitWorktrees(@Query('cwd') cwd?: string): Promise<GitWorktrees> {
    return wrapRuntimeAsync(() => getGitWorktrees(cwd ?? process.cwd()));
  }

  @Post('git-worktree-add')
  @HttpCode(HttpStatus.OK)
  gitWorktreeAdd(
    @Body() dto: GitWorktreeAddRequest,
  ): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      addGitWorktree(dto?.cwd ?? process.cwd(), {
        path: dto?.path ?? '',
        branch: dto?.branch,
        createBranch: Boolean(dto?.createBranch),
        startPoint: dto?.startPoint,
        detach: Boolean(dto?.detach),
      }),
    );
  }

  @Post('git-worktree-remove')
  @HttpCode(HttpStatus.OK)
  gitWorktreeRemove(
    @Body() dto: GitWorktreeRemoveRequest,
  ): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      removeGitWorktree(
        dto?.cwd ?? process.cwd(),
        dto?.path ?? '',
        Boolean(dto?.force),
      ),
    );
  }

  @Post('git-worktree-lock')
  @HttpCode(HttpStatus.OK)
  gitWorktreeLock(
    @Body() dto: GitWorktreeLockRequest,
  ): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      lockGitWorktree(dto?.cwd ?? process.cwd(), dto?.path ?? '', dto?.reason),
    );
  }

  @Post('git-worktree-unlock')
  @HttpCode(HttpStatus.OK)
  gitWorktreeUnlock(
    @Body() dto: GitWorktreePathRequest,
  ): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() =>
      unlockGitWorktree(dto?.cwd ?? process.cwd(), dto?.path ?? ''),
    );
  }

  @Post('git-worktree-prune')
  @HttpCode(HttpStatus.OK)
  gitWorktreePrune(@Body() dto: GitCwdRequest): Promise<GitMutationResult> {
    return wrapRuntimeAsync(() => pruneGitWorktrees(dto?.cwd ?? process.cwd()));
  }
}
