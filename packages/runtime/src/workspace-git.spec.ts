import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BadRequestError } from './errors.js';
import { getGitStatus } from './workspace-files.js';
import {
  checkoutGitBranch,
  commitGit,
  getGitBranches,
  getGitSync,
  gitExec,
  isValidBranchName,
  stageGitPaths,
  unstageGitPaths,
} from './workspace-git.js';

describe('workspace-git', () => {
  const tempDirs: string[] = [];

  async function initTempRepo(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'morse-git-'));
    tempDirs.push(dir);
    const init = await gitExec(['init', '-b', 'main'], dir);
    if (!init.ok) {
      await gitExec(['init'], dir);
      await gitExec(['checkout', '-b', 'main'], dir);
    }
    await gitExec(['config', 'user.name', 'Morse Test'], dir);
    await gitExec(['config', 'user.email', 'morse@example.com'], dir);
    await gitExec(['config', 'commit.gpgsign', 'false'], dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates git branch names conservatively', () => {
    expect(isValidBranchName('main')).toBe(true);
    expect(isValidBranchName('feat/right-git-panel')).toBe(true);
    expect(isValidBranchName('release/1.2.3')).toBe(true);

    expect(isValidBranchName('')).toBe(false);
    expect(isValidBranchName('-b')).toBe(false);
    expect(isValidBranchName('feat..bar')).toBe(false);
    expect(isValidBranchName('feat bar')).toBe(false);
    expect(isValidBranchName('feat/')).toBe(false);
    expect(isValidBranchName('bad@{1}')).toBe(false);
    expect(isValidBranchName('bad:name')).toBe(false);
  });

  it('stages, unstages on unborn HEAD, commits, amends, and switches/creates branches', async () => {
    const dir = await initTempRepo();
    await writeFile(join(dir, 'hello.txt'), 'v1\n', 'utf8');

    // Stage untracked file on unborn HEAD
    const staged = await stageGitPaths(dir, ['hello.txt']);
    expect(staged.isRepo).toBe(true);
    expect(staged.files).toEqual([{ path: 'hello.txt', status: 'A ' }]);

    // Unstage on unborn HEAD falls back to `git rm --cached`
    const unstaged = await unstageGitPaths(dir, ['hello.txt']);
    expect(unstaged.files).toEqual([{ path: 'hello.txt', status: '??' }]);

    // Commit requires message and staged changes
    const emptyMsg = await commitGit(dir, '   ');
    expect(emptyMsg.ok).toBe(false);

    const nothingStaged = await commitGit(dir, 'Initial commit');
    expect(nothingStaged.ok).toBe(false);
    expect(nothingStaged.message ?? '').toMatch(/Nothing is staged/i);

    // Stage again and commit
    await stageGitPaths(dir, ['hello.txt']);
    const committed = await commitGit(dir, 'Initial commit');
    expect(committed.ok).toBe(true);

    const clean = await getGitStatus(dir);
    expect(clean.files).toHaveLength(0);
    expect(clean.branch).toBe('main');

    // Modify, stage, and amend commit
    await writeFile(join(dir, 'hello.txt'), 'v2\n', 'utf8');
    await stageGitPaths(dir, ['hello.txt']);
    const amended = await commitGit(dir, 'Initial commit (amended)', true);
    expect(amended.ok).toBe(true);

    // Create new branch and switch back
    const created = await checkoutGitBranch(dir, 'feat/sidebar', true);
    expect(created.ok).toBe(true);

    const branches = await getGitBranches(dir);
    expect(branches.isRepo).toBe(true);
    expect(branches.current).toBe('feat/sidebar');
    expect(branches.local).toContain('main');
    expect(branches.local).toContain('feat/sidebar');

    const switched = await checkoutGitBranch(dir, 'main', false);
    expect(switched.ok).toBe(true);
    const afterSwitch = await getGitBranches(dir);
    expect(afterSwitch.current).toBe('main');

    // Invalid branch name rejected cleanly
    const badBranch = await checkoutGitBranch(dir, '--orphan', true);
    expect(badBranch.ok).toBe(false);

    // Sync without upstream reports 0/0
    const sync = await getGitSync(dir);
    expect(sync.isRepo).toBe(true);
    expect(sync.branch).toBe('main');
    expect(sync.ahead).toBe(0);
    expect(sync.behind).toBe(0);
  });

  it('rejects staging paths that escape the workspace root', async () => {
    const dir = await initTempRepo();
    await expect(stageGitPaths(dir, ['../outside.txt'])).rejects.toThrow(
      BadRequestError,
    );
  });
});
