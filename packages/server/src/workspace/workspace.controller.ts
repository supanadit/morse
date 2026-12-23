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
} from '@nestjs/common';
import type {
  DirectoryListing,
  GitBranches,
  GitCheckoutRequest,
  GitCommitRequest,
  GitCwdRequest,
  GitMutationResult,
  GitPathsRequest,
  GitStatus,
  GitSync,
  GitSyncMutationResult,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceFilesListing,
  WorkspaceGitDiff,
} from '@morse/protocol';
import {
  checkoutGitBranch,
  commitGit,
  getGitBranches,
  getGitDiff,
  getGitStatus,
  getGitSync,
  listWorkspaceDir,
  listWorkspaceFiles,
  pullGit,
  pushGit,
  readWorkspaceFile,
  stageGitPaths,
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
  listFiles(@Query('cwd') cwd?: string): Promise<WorkspaceFilesListing> {
    return wrapRuntimeAsync(() => listWorkspaceFiles(cwd ?? process.cwd()));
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

  @Get('git-status')
  gitStatus(@Query('cwd') cwd?: string): Promise<GitStatus> {
    return wrapRuntimeAsync(() => getGitStatus(cwd ?? process.cwd()));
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
}
