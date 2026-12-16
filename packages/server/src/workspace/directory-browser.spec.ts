import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvalidDirectoryPathError,
  UnreadableDirectoryError,
  browseDirectory,
} from './directory-browser.js';

describe('browseDirectory', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'morse-dir-browser-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists sorted visible subdirectories and detects git repos', async () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'zeta'));
    mkdirSync(join(root, 'alpha'));
    mkdirSync(join(root, '.hidden'));
    mkdirSync(join(root, 'node_modules'));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'file.txt'), 'hello');

    const listing = await browseDirectory(root, { defaultPath: root });

    expect(listing.path).toBe(root);
    expect(listing.parent).toBe(dirname(root));
    expect(listing.isGitRepo).toBe(true);
    expect(listing.directories).toEqual([
      { name: 'alpha', path: join(root, 'alpha') },
      { name: 'zeta', path: join(root, 'zeta') },
    ]);
    expect(listing.roots.some((r) => r.path === root)).toBe(true);
  });

  it('uses defaultPath when path is omitted', async () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'app'));

    const listing = await browseDirectory(undefined, { defaultPath: root });

    expect(listing.path).toBe(root);
    expect(listing.isGitRepo).toBe(false);
    expect(listing.directories.map((d) => d.name)).toEqual(['app']);
  });

  it('rejects relative paths', async () => {
    const root = makeTempDir();
    await expect(
      browseDirectory('relative/path', { defaultPath: root }),
    ).rejects.toThrow(InvalidDirectoryPathError);
  });

  it('throws UnreadableDirectoryError when target does not exist or is a file', async () => {
    const root = makeTempDir();
    const filePath = join(root, 'not-a-dir.txt');
    writeFileSync(filePath, 'content');

    await expect(
      browseDirectory(join(root, 'missing'), { defaultPath: root }),
    ).rejects.toThrow(UnreadableDirectoryError);

    await expect(
      browseDirectory(filePath, { defaultPath: root }),
    ).rejects.toThrow(UnreadableDirectoryError);
  });
});
