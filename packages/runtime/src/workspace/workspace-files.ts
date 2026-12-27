import { execFile } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  GitFileStatus,
  GitStatus,
  WorkspaceDirItem,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceFilesListing,
  WorkspaceGitDiff,
} from '@morse/protocol';
import { BadRequestError, NotFoundError } from '../errors.js';
import { DEFAULT_SKIP_DIRS, isBinaryBuffer } from './workspace-common.js';

/** Maximum bytes loaded for a single code-viewer preview tab (512 KB). */
export const MAX_PREVIEW_BYTES = 512 * 1024;

/** Maximum bytes served by the raw image preview endpoint (25 MB). */
export const MAX_RAW_IMAGE_BYTES = 25 * 1024 * 1024;

/** Browser-renderable image extensions mapped to their MIME types. */
const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

/** Returns a browser-renderable image MIME type for `filePath`, if recognized. */
export function imageMimeTypeForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext];
}

export interface ResolvedWorkspaceImageFile {
  absolutePath: string;
  path: string;
  mimeType: string;
  size: number;
}

/** Maximum flat file paths returned for search/quick-open indexing. */
const MAX_INDEX_FILES = 5_000;

/** TTL and cap for the workspace file/directory index cache. */
const FILES_CACHE_TTL_MS = 30_000;
const MAX_CACHED_WORKSPACES = 8;

interface CachedFilesEntry {
  listing: WorkspaceFilesListing;
  at: number;
}

const workspaceFilesCache = new Map<string, CachedFilesEntry>();
const workspaceFilesInFlight = new Map<string, Promise<WorkspaceFilesListing>>();

/** Clears cached workspace file indexes (one root or all). */
export function clearWorkspaceFilesCache(cwd?: string): void {
  if (cwd === undefined) {
    workspaceFilesCache.clear();
    workspaceFilesInFlight.clear();
    return;
  }
  const key = resolve(cwd);
  workspaceFilesCache.delete(key);
  workspaceFilesInFlight.delete(key);
}

/** Directories skipped during non-git fallback recursive file indexing. */
const FALLBACK_SKIP_DIRS = DEFAULT_SKIP_DIRS;

/** Convert platform path separators to POSIX `/` for wire consistency. */
export function toPosixPath(path: string): string {
  return path.split('\\').join('/');
}

/**
 * Resolve a client-supplied relative path under `cwd`, rejecting absolute paths
 * and any traversal that escapes the workspace root.
 */
export function resolveWithin(
  cwd: string,
  requested: string,
  options: { allowRoot?: boolean } = {},
): string {
  const trimmed = requested.trim();
  if (!trimmed || trimmed === '.') {
    if (options.allowRoot) {
      return resolve(cwd);
    }
    throw new BadRequestError('A relative file path is required.');
  }
  if (isAbsolute(trimmed)) {
    throw new BadRequestError('Path must be relative to the workspace.');
  }
  const root = resolve(cwd);
  const target = resolve(root, trimmed);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new BadRequestError('Path escapes the workspace root.');
  }
  if (rel.length === 0 && !options.allowRoot) {
    throw new BadRequestError('Path must point to a file inside the workspace.');
  }
  return target;
}

/**
 * Require a valid existing directory root for workspace operations.
 */
export async function ensureWorkspaceRoot(cwd: string): Promise<string> {
  const trimmed = cwd.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new BadRequestError(`Workspace path must be absolute: ${cwd}`);
  }
  const root = resolve(trimmed);
  let info;
  try {
    info = await stat(root);
  } catch (error) {
    throw new NotFoundError(
      `Cannot read workspace ${root}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!info.isDirectory()) {
    throw new BadRequestError(`Workspace path is not a directory: ${root}`);
  }
  return root;
}

/**
 * Read a single file for the code viewer. Caps content at `MAX_PREVIEW_BYTES`
 * and marks NUL-containing files as binary with empty content.
 */
export async function readWorkspaceFile(
  cwd: string,
  requested: string,
): Promise<WorkspaceFilePreview> {
  const root = await ensureWorkspaceRoot(cwd);
  const target = resolveWithin(root, requested);
  const info = await stat(target).catch(() => undefined);
  if (!info) {
    throw new NotFoundError(`No such file: ${requested}`);
  }
  if (info.isDirectory()) {
    throw new BadRequestError(`${requested} is a directory, not a file.`);
  }
  const handle = await open(target, 'r');
  try {
    const length = Math.min(info.size, MAX_PREVIEW_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    const slice = buffer.subarray(0, bytesRead);
    const binary = isBinaryBuffer(slice, bytesRead);
    const mimeType = imageMimeTypeForPath(target);
    return {
      path: toPosixPath(relative(root, target)),
      content: binary ? '' : slice.toString('utf8'),
      size: info.size,
      truncated: info.size > bytesRead,
      binary,
      ...(mimeType ? { mimeType } : {}),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Validate and resolve an image file inside `cwd` for raw streaming preview.
 * Rejects non-image extensions, directories, path traversal, and oversized files.
 */
export async function resolveWorkspaceImageFile(
  cwd: string,
  requested: string,
): Promise<ResolvedWorkspaceImageFile> {
  const root = await ensureWorkspaceRoot(cwd);
  const target = resolveWithin(root, requested);
  const info = await stat(target).catch(() => undefined);
  if (!info) {
    throw new NotFoundError(`No such file: ${requested}`);
  }
  if (info.isDirectory()) {
    throw new BadRequestError(`${requested} is a directory, not a file.`);
  }
  const mimeType = imageMimeTypeForPath(target);
  if (!mimeType) {
    throw new BadRequestError(`Unsupported image file type: ${requested}`);
  }
  if (info.size > MAX_RAW_IMAGE_BYTES) {
    throw new BadRequestError(
      `Image file exceeds the ${Math.round(MAX_RAW_IMAGE_BYTES / (1024 * 1024))} MB preview limit.`,
    );
  }
  return {
    absolutePath: target,
    path: toPosixPath(relative(root, target)),
    mimeType,
    size: info.size,
  };
}

/**
 * List immediate children (folders and files) of one directory inside `cwd`.
 * Only skips `.git` so hidden configs (`.env`, etc.) remain viewable.
 */
export async function listWorkspaceDir(
  cwd: string,
  requested = '',
): Promise<WorkspaceDirListing> {
  const root = await ensureWorkspaceRoot(cwd);
  const target = resolveWithin(root, requested, { allowRoot: true });
  let dirEntries;
  try {
    dirEntries = await readdir(target, { withFileTypes: true });
  } catch (error) {
    throw new NotFoundError(
      `Cannot list directory ${requested || '.'}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const items: WorkspaceDirItem[] = [];
  for (const entry of dirEntries) {
    if (entry.name === '.git') {
      continue;
    }
    const fullPath = join(target, entry.name);
    const relPath = toPosixPath(relative(root, fullPath));
    if (entry.isDirectory()) {
      items.push({ name: entry.name, path: relPath, kind: 'dir' });
    } else if (entry.isFile()) {
      const info = await stat(fullPath).catch(() => undefined);
      items.push({
        name: entry.name,
        path: relPath,
        kind: 'file',
        ...(info ? { size: info.size } : {}),
      });
    }
  }

  items.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'dir' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return {
    path: toPosixPath(relative(root, target)),
    entries: items,
  };
}

/**
 * Return a flat list of project-relative file and directory paths for
 * quick-open, `@mention` completion, and search.
 * Uses `git ls-files` inside git repositories and falls back to a filtered walk,
 * with a bounded LRU cache so repeated `@` triggers stay instantaneous.
 */
export async function listWorkspaceFiles(
  cwd: string,
  options: { fresh?: boolean } = {},
): Promise<WorkspaceFilesListing> {
  const root = await ensureWorkspaceRoot(cwd);
  const now = Date.now();
  const cached = workspaceFilesCache.get(root);
  if (!options.fresh && cached && now - cached.at < FILES_CACHE_TTL_MS) {
    workspaceFilesCache.delete(root);
    workspaceFilesCache.set(root, cached);
    return cached.listing;
  }

  const pending = workspaceFilesInFlight.get(root);
  if (pending && !options.fresh) {
    return pending;
  }

  const task = scanWorkspaceFiles(root)
    .then((listing) => {
      workspaceFilesCache.delete(root);
      workspaceFilesCache.set(root, { listing, at: Date.now() });
      while (workspaceFilesCache.size > MAX_CACHED_WORKSPACES) {
        const oldest = workspaceFilesCache.keys().next().value;
        if (oldest === undefined) break;
        workspaceFilesCache.delete(oldest);
      }
      return listing;
    })
    .finally(() => {
      workspaceFilesInFlight.delete(root);
    });

  workspaceFilesInFlight.set(root, task);
  return task;
}

async function scanWorkspaceFiles(root: string): Promise<WorkspaceFilesListing> {
  const gitOutput = await gitText(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    root,
  );
  if (gitOutput !== undefined) {
    const all = gitOutput
      .split('\0')
      .map((item) => toPosixPath(item))
      .filter((item) => item.length > 0);
    const truncated = all.length > MAX_INDEX_FILES;
    const files = truncated ? all.slice(0, MAX_INDEX_FILES) : all;
    const directories = collectDirectoriesFromPaths(files);
    return {
      cwd: root,
      files,
      directories,
      truncated,
    };
  }

  const files: string[] = [];
  const dirSet = new Set<string>();
  let truncated = false;
  async function walk(dir: string): Promise<void> {
    if (files.length >= MAX_INDEX_FILES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_INDEX_FILES) {
        truncated = true;
        return;
      }
      if (entry.isDirectory()) {
        if (!FALLBACK_SKIP_DIRS.has(entry.name)) {
          const full = join(dir, entry.name);
          const rel = toPosixPath(relative(root, full));
          if (rel) dirSet.add(rel);
          await walk(full);
        }
      } else if (entry.isFile()) {
        files.push(toPosixPath(relative(root, join(dir, entry.name))));
      }
    }
  }
  await walk(root);
  files.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  for (const dir of collectDirectoriesFromPaths(files)) {
    dirSet.add(dir);
  }
  const directories = [...dirSet].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
  return { cwd: root, files, directories, truncated };
}

function collectDirectoriesFromPaths(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const filePath of paths) {
    let idx = filePath.indexOf('/');
    while (idx !== -1) {
      const dir = filePath.slice(0, idx);
      if (dir) dirs.add(dir);
      idx = filePath.indexOf('/', idx + 1);
    }
  }
  return [...dirs].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
}

/** Run a read-only `git` command, returning stdout or `undefined` on error. */
export function gitText(
  args: string[],
  cwd: string,
): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: 5_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => resolvePromise(error ? undefined : stdout),
    );
  });
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into normalized entries.
 */
export function parsePorcelainStatus(output: string): GitFileStatus[] {
  const files: GitFileStatus[] = [];
  const records = output.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || rec.length < 4) {
      continue;
    }
    const status = rec.slice(0, 2);
    const path = toPosixPath(rec.slice(3));
    if (status[0] === 'R' || status[0] === 'C') {
      // `-z` outputs the original path as the next NUL-separated record.
      i += 1;
    }
    files.push({ path, status });
  }
  return files;
}

/** Read working-tree git status and current branch name for `cwd`. */
export async function getGitStatus(cwd: string): Promise<GitStatus> {
  const root = await ensureWorkspaceRoot(cwd);
  const statusOut = await gitText(
    ['status', '--porcelain=v1', '-z', '-uall'],
    root,
  );
  if (statusOut === undefined) {
    return { isRepo: false, files: [] };
  }
  const branchOut = await gitText(['branch', '--show-current'], root);
  const branch = branchOut?.trim() || undefined;
  return {
    isRepo: true,
    files: parsePorcelainStatus(statusOut),
    ...(branch ? { branch } : {}),
  };
}

/**
 * Read the unified diff for one file against `HEAD`, or within a specific commit
 * when `commitHash` is provided.
 */
export async function getGitDiff(
  cwd: string,
  requested: string,
  commitHash?: string,
): Promise<WorkspaceGitDiff> {
  const root = await ensureWorkspaceRoot(cwd);
  const target = resolveWithin(root, requested);
  const relPath = toPosixPath(relative(root, target));
  const cleanCommit = commitHash?.trim();
  if (cleanCommit && !/^[0-9a-f]{4,40}$/i.test(cleanCommit)) {
    throw new BadRequestError(`Invalid commit hash: ${cleanCommit}`);
  }

  let diff: string | undefined;
  if (cleanCommit) {
    diff = await gitText(
      ['show', '--format=', '--no-color', cleanCommit, '--', relPath],
      root,
    );
  } else {
    diff = await gitText(['diff', '--no-color', 'HEAD', '--', relPath], root);
    if (diff === undefined) {
      // Unborn HEAD (no commits yet): fall back to index vs worktree.
      diff = await gitText(['diff', '--no-color', '--', relPath], root);
    }
  }

  return {
    path: relPath,
    diff: diff ?? '',
  };
}
