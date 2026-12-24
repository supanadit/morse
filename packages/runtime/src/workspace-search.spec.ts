import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  matchesFileMask,
  parseFileMask,
  searchWorkspaceText,
} from './workspace-search.js';

describe('workspace-search', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morse-search-'));
    await mkdir(join(root, 'src', 'utils'), { recursive: true });
    await writeFile(
      join(root, 'src', 'app.ts'),
      [
        'export function fooBar() {',
        '  const foo = "Foo foo";',
        '  return foo + " foobar";',
        '}',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(root, 'src', 'app.spec.ts'),
      'it("tests foo", () => {});\n',
      'utf8',
    );
    await writeFile(
      join(root, 'src', 'utils', 'helper.ts'),
      'export const HELPER = "foo";\r\nexport const NUM = 42;\r\n',
      'utf8',
    );
    await writeFile(
      join(root, 'README.md'),
      '# Demo\nContains foo and FOO references.\n',
      'utf8',
    );
    await writeFile(join(root, 'bin.dat'), Buffer.from([0x66, 0x6f, 0x6f, 0x00]));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns empty results for empty query', async () => {
    const res = await searchWorkspaceText({ cwd: root, query: '' });
    expect(res.results).toEqual([]);
    expect(res.totalMatches).toBe(0);
    expect(res.scannedFiles).toBe(0);
  });

  it('finds literal case-insensitive matches across files and skips binaries', async () => {
    const res = await searchWorkspaceText({ cwd: root, query: 'foo' });
    expect(res.truncated).toBe(false);
    expect(res.results.map((r) => r.path)).not.toContain('bin.dat');
    const line2 = res.results.find(
      (r) => r.path === 'src/app.ts' && r.line === 2,
    );
    expect(line2).toBeDefined();
    expect(line2!.matches).toEqual([
      { start: 8, end: 11 },
      { start: 15, end: 18 },
      { start: 19, end: 22 },
    ]);
    expect(line2!.column).toBe(9);
  });

  it('honors matchCase and wholeWord flags', async () => {
    const sensitive = await searchWorkspaceText({
      cwd: root,
      query: 'FOO',
      matchCase: true,
    });
    expect(sensitive.results).toHaveLength(1);
    expect(sensitive.results[0]?.path).toBe('README.md');

    const whole = await searchWorkspaceText({
      cwd: root,
      query: 'foo',
      wholeWord: true,
    });
    expect(whole.results.some((r) => r.path === 'src/app.ts' && r.line === 1)).toBe(false);
    const line3 = whole.results.find((r) => r.path === 'src/app.ts' && r.line === 3);
    expect(line3?.matches).toHaveLength(1);
    expect(line3?.lineText.slice(line3.matches[0]!.start, line3.matches[0]!.end)).toBe('foo');
  });

  it('supports regex and throws on invalid regex', async () => {
    const res = await searchWorkspaceText({
      cwd: root,
      query: 'NUM\\s*=\\s*\\d+',
      regex: true,
    });
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.path).toBe('src/utils/helper.ts');
    expect(res.results[0]?.line).toBe(2);

    await expect(
      searchWorkspaceText({ cwd: root, query: '[unclosed', regex: true }),
    ).rejects.toThrow(/Invalid regular expression/i);
  });

  it('filters by fileMask including exclusions and directory scope', async () => {
    const mask = parseFileMask('*.ts, !*.spec.ts');
    expect(matchesFileMask('src/app.ts', mask)).toBe(true);
    expect(matchesFileMask('src/app.spec.ts', mask)).toBe(false);
    expect(matchesFileMask('README.md', mask)).toBe(false);

    const masked = await searchWorkspaceText({
      cwd: root,
      query: 'foo',
      fileMask: '*.ts, !*.spec.ts',
    });
    expect(masked.results.every((r) => r.path.endsWith('.ts') && !r.path.endsWith('.spec.ts'))).toBe(true);

    const dirScoped = await searchWorkspaceText({
      cwd: root,
      query: 'foo',
      directory: 'src/utils',
    });
    expect(dirScoped.results.map((r) => r.path)).toEqual(['src/utils/helper.ts']);
  });

  it('supports explicit paths scope and rejects traversal', async () => {
    const open = await searchWorkspaceText({
      cwd: root,
      query: 'foo',
      paths: ['README.md'],
    });
    expect(open.results.map((r) => r.path)).toEqual(['README.md']);

    await expect(
      searchWorkspaceText({ cwd: root, query: 'foo', paths: ['../escape.ts'] }),
    ).rejects.toThrow();
  });

  it('truncates cleanly when maxMatches is reached', async () => {
    const res = await searchWorkspaceText({
      cwd: root,
      query: 'foo',
      maxMatches: 2,
    });
    expect(res.results).toHaveLength(2);
    expect(res.truncated).toBe(true);
  });
});
