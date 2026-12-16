import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { DirectoryEntry, DirectoryListing } from '@morse/protocol';

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.angular',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

export interface BrowseOptions {
  /** Directories offered as quick-jump chips in the modal. */
  roots?: readonly string[];
  /** Starting folder when the client does not specify a path. */
  defaultPath: string;
}

export class InvalidDirectoryPathError extends Error {}

export class UnreadableDirectoryError extends Error {}

/**
 * Lists the immediate subdirectories of one folder on the host filesystem.
 * Read-only and never creates directories.
 */
export async function browseDirectory(
  path: string | undefined,
  options: BrowseOptions,
): Promise<DirectoryListing> {
  const requested = path?.trim();
  if (requested && !isAbsolute(requested)) {
    throw new InvalidDirectoryPathError(
      `A folder path must be absolute: ${requested}`,
    );
  }

  const start = resolve(
    requested && requested.length > 0 ? requested : options.defaultPath,
  );

  let info;
  try {
    info = await stat(start);
  } catch (error) {
    throw new UnreadableDirectoryError(
      `Cannot read folder ${start}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!info.isDirectory()) {
    throw new UnreadableDirectoryError(`Not a directory: ${start}`);
  }

  let entries;
  try {
    entries = await readdir(start, { withFileTypes: true });
  } catch (error) {
    throw new UnreadableDirectoryError(
      `Cannot list folder ${start}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const directories: DirectoryEntry[] = entries
    .filter((entry) => entry.isDirectory())
    .filter((entry) => !shouldSkip(entry.name))
    .map((entry) => ({ name: entry.name, path: join(start, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const parent = dirname(start);
  return {
    path: start,
    parent: parent === start ? undefined : parent,
    directories,
    isGitRepo: await hasGitDir(start),
    roots: shortcutRoots(options),
  };
}

function shouldSkip(name: string): boolean {
  return name.startsWith('.') || SKIPPED_DIRECTORIES.has(name);
}

async function hasGitDir(path: string): Promise<boolean> {
  try {
    await stat(join(path, '.git'));
    return true;
  } catch {
    return false;
  }
}

function shortcutRoots(options: BrowseOptions): DirectoryEntry[] {
  const seen = new Set<string>();
  const roots: DirectoryEntry[] = [];
  for (const candidate of [
    ...(options.roots ?? []),
    homedir(),
    options.defaultPath,
  ]) {
    if (!candidate || !isAbsolute(candidate)) {
      continue;
    }
    const resolved = resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    roots.push({ name: basename(resolved) || resolved, path: resolved });
  }
  return roots;
}
