import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_PREVIEW_BYTES,
  imageMimeTypeForPath,
  listWorkspaceDir,
  listWorkspaceFiles,
  parsePorcelainStatus,
  readWorkspaceFile,
  resolveWithin,
  resolveWorkspaceImageFile,
} from './workspace-files.js';

describe('workspace-files', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morse-ws-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    await writeFile(join(root, '.env'), 'SECRET=1\n', 'utf8');
    await writeFile(join(root, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('rejects absolute paths and traversal outside workspace root', () => {
    expect(() => resolveWithin(root, '/etc/passwd')).toThrow();
    expect(() => resolveWithin(root, '../secret.txt')).toThrow();
    expect(() => resolveWithin(root, 'src/../../secret.txt')).toThrow();
    expect(() => resolveWithin(root, '')).toThrow();
    expect(resolveWithin(root, '', { allowRoot: true })).toBe(root);
    expect(resolveWithin(root, 'src/index.ts')).toBe(join(root, 'src', 'index.ts'));
  });

  it('reads text files, detects binary files, and truncates oversized files', async () => {
    const text = await readWorkspaceFile(root, 'src/index.ts');
    expect(text.binary).toBe(false);
    expect(text.truncated).toBe(false);
    expect(text.path).toBe('src/index.ts');
    expect(text.content).toContain('export const x = 1;');

    const bin = await readWorkspaceFile(root, 'bin.dat');
    expect(bin.binary).toBe(true);
    expect(bin.content).toBe('');

    const big = Buffer.alloc(MAX_PREVIEW_BYTES + 100, 0x61);
    await writeFile(join(root, 'big.txt'), big);
    const preview = await readWorkspaceFile(root, 'big.txt');
    expect(preview.truncated).toBe(true);
    expect(preview.content.length).toBe(MAX_PREVIEW_BYTES);
    expect(preview.size).toBe(MAX_PREVIEW_BYTES + 100);
  });

  it('lists directories before files and keeps dotfiles like .env while skipping .git', async () => {
    await mkdir(join(root, '.git'), { recursive: true });
    const listing = await listWorkspaceDir(root);
    expect(listing.path).toBe('');
    expect(listing.entries.map((e) => e.name)).toEqual(['src', '.env', 'bin.dat']);
    expect(listing.entries[0]?.kind).toBe('dir');
  });

  it('falls back to recursive walk for non-git directories and includes directories', async () => {
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), '');
    const result = await listWorkspaceFiles(root, { fresh: true });
    expect(result.files).toEqual(['.env', 'bin.dat', 'src/index.ts']);
    expect(result.directories).toEqual(['src']);
    expect(result.truncated).toBe(false);
  });

  it('parses porcelain v1 -z git status including renames', () => {
    const raw = ' M src/a.ts\0?? src/new.ts\0R  src/renamed.ts\0src/old.ts\0';
    expect(parsePorcelainStatus(raw)).toEqual([
      { path: 'src/a.ts', status: ' M' },
      { path: 'src/new.ts', status: '??' },
      { path: 'src/renamed.ts', status: 'R ' },
    ]);
  });

  it('detects image MIME types and resolves workspace image files safely', async () => {
    expect(imageMimeTypeForPath('public/favicon.ico')).toBe('image/x-icon');
    expect(imageMimeTypeForPath('public/logo.SVG')).toBe('image/svg+xml');
    expect(imageMimeTypeForPath('assets/pic.png')).toBe('image/png');
    expect(imageMimeTypeForPath('src/index.ts')).toBeUndefined();

    await writeFile(
      join(root, 'favicon.ico'),
      Buffer.from([0x00, 0x00, 0x01, 0x00]),
    );
    await writeFile(
      join(root, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>',
      'utf8',
    );

    const icoPreview = await readWorkspaceFile(root, 'favicon.ico');
    expect(icoPreview.binary).toBe(true);
    expect(icoPreview.mimeType).toBe('image/x-icon');

    const svgPreview = await readWorkspaceFile(root, 'icon.svg');
    expect(svgPreview.binary).toBe(false);
    expect(svgPreview.mimeType).toBe('image/svg+xml');
    expect(svgPreview.content).toContain('<svg');

    const resolvedIco = await resolveWorkspaceImageFile(root, 'favicon.ico');
    expect(resolvedIco).toEqual({
      absolutePath: join(root, 'favicon.ico'),
      path: 'favicon.ico',
      mimeType: 'image/x-icon',
      size: 4,
    });

    await expect(
      resolveWorkspaceImageFile(root, 'src/index.ts'),
    ).rejects.toThrow(/Unsupported image file type/);
    await expect(
      resolveWorkspaceImageFile(root, '../secret.png'),
    ).rejects.toThrow(/escapes the workspace root/);
    await expect(
      resolveWorkspaceImageFile(root, 'src'),
    ).rejects.toThrow(/is a directory/);
    await expect(
      resolveWorkspaceImageFile(root, 'missing.png'),
    ).rejects.toThrow(/No such file/);
  });
});
