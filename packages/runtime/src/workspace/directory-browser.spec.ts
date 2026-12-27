import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvalidDirectoryPathError,
  UnreadableDirectoryError,
  browseDirectory,
} from './directory-browser.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-dir-browser-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('browseDirectory', () => {
  it('lists sorted non-hidden subdirectories and detects git repos', async () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'zeta'));
    mkdirSync(join(root, 'alpha'));
    mkdirSync(join(root, 'node_modules'));
    mkdirSync(join(root, '.hidden'));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'README.md'), 'hi');

    const listing = await browseDirectory(root, {
      defaultPath: root,
      roots: [root],
    });

    expect(listing.isGitRepo).toBe(true);
    expect(listing.directories.map((d) => d.name)).toEqual(['alpha', 'zeta']);
    expect(listing.roots.some((r) => r.path === root)).toBe(true);
  });

  it('rejects relative paths and unreadable/file paths', async () => {
    const root = makeTempDir();
    const filePath = join(root, 'file.txt');
    writeFileSync(filePath, 'x');

    await expect(
      browseDirectory('relative/path', { defaultPath: root }),
    ).rejects.toBeInstanceOf(InvalidDirectoryPathError);

    await expect(
      browseDirectory(filePath, { defaultPath: root }),
    ).rejects.toBeInstanceOf(UnreadableDirectoryError);

    await expect(
      browseDirectory(join(root, 'does-not-exist'), { defaultPath: root }),
    ).rejects.toBeInstanceOf(UnreadableDirectoryError);
  });
});
