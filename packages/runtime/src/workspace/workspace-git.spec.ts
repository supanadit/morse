import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BadRequestError } from '../errors.js';
import { getGitStatus } from './workspace-files.js';
import {
  addGitWorktree,
  checkoutGitBranch,
  commitGit,
  getGitBranches,
  getGitCommitFiles,
  getGitLog,
  getGitRepos,
  getGitSync,
  getGitWorktrees,
  gitExec,
  isValidBranchName,
  lockGitWorktree,
  parseWorktreeListPorcelain,
  pruneGitWorktrees,
  removeGitWorktree,
  stageGitPaths,
  unlockGitWorktree,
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

  it('reads paginated git log (including body, parents, refs, --all) and commit files', async () => {
    const dir = await initTempRepo();
    await writeFile(join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
    await stageGitPaths(dir, ['a.ts']);
    await commitGit(dir, 'feat: initial commit\n\nDetailed body line.');

    await writeFile(join(dir, 'b.ts'), 'export const b = 2;\n', 'utf8');
    await stageGitPaths(dir, ['b.ts']);
    await commitGit(dir, 'feat: add b');

    const page1 = await getGitLog(dir, { max: 1, skip: 0 });
    expect(page1.isRepo).toBe(true);
    expect(page1.branch).toBe('main');
    expect(page1.commits).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.commits[0]?.subject).toBe('feat: add b');

    const page2 = await getGitLog(dir, { max: 5, skip: 1 });
    expect(page2.commits).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.commits[0]?.subject).toBe('feat: initial commit');
    expect(page2.commits[0]?.body).toBe('Detailed body line.');
    expect(page2.commits[0]?.author).toBe('Morse Test');
    expect(page2.commits[0]?.authorEmail).toBe('morse@example.com');

    const all = await getGitLog(dir, { ref: '--all' });
    expect(all.commits).toHaveLength(2);

    const files = await getGitCommitFiles(dir, page1.commits[0]!.hash);
    expect(files.isRepo).toBe(true);
    expect(files.files).toEqual([{ path: 'b.ts', status: 'A ' }]);

    await expect(getGitLog(dir, { ref: '--evil' })).rejects.toThrow(
      BadRequestError,
    );
    await expect(getGitCommitFiles(dir, 'not-a-hash!')).rejects.toThrow(
      BadRequestError,
    );
  });

  it('discovers nested sibling git repositories inside a non-git parent workspace', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'morse-multirepo-'));
    tempDirs.push(parent);

    const repoA = join(parent, 'service-a');
    const repoB = join(parent, 'service-b');
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });

    for (const repo of [repoA, repoB]) {
      const init = await gitExec(['init', '-b', 'main'], repo);
      if (!init.ok) {
        await gitExec(['init'], repo);
        await gitExec(['checkout', '-b', 'main'], repo);
      }
      await gitExec(['config', 'user.name', 'Morse Test'], repo);
      await gitExec(['config', 'user.email', 'morse@example.com'], repo);
      await gitExec(['config', 'commit.gpgsign', 'false'], repo);
      await writeFile(join(repo, 'README.md'), 'init\n', 'utf8');
      await stageGitPaths(repo, ['README.md']);
      await commitGit(repo, 'init');
    }

    // Leave repoB dirty so changedCount is populated.
    await writeFile(join(repoB, 'README.md'), 'changed\n', 'utf8');

    const discovered = await getGitRepos(parent);
    expect(discovered.isRepo).toBe(true);
    expect(discovered.repos).toHaveLength(2);
    expect(discovered.repos.map((r) => r.path)).toEqual([
      'service-a',
      'service-b',
    ]);
    expect(discovered.repos[0]).toMatchObject({
      name: 'service-a',
      current: false,
      branch: 'main',
      changedCount: 0,
    });
    expect(discovered.repos[1]).toMatchObject({
      name: 'service-b',
      current: false,
      branch: 'main',
      changedCount: 1,
    });
  });

  it('counts staged renames and untracked files identically to getGitStatus', async () => {
    const repo = await initTempRepo();
    await writeFile(join(repo, 'old.txt'), 'hello rename\n', 'utf8');
    await stageGitPaths(repo, ['old.txt']);
    await commitGit(repo, 'initial');

    await gitExec(['mv', 'old.txt', 'new.txt'], repo);
    await writeFile(join(repo, 'extra.txt'), 'untracked\n', 'utf8');

    const [status, discovered] = await Promise.all([
      getGitStatus(repo),
      getGitRepos(repo),
    ]);

    expect(discovered.repos).toHaveLength(1);
    expect(status.files).toHaveLength(2);
    expect(discovered.repos[0]?.changedCount).toBe(status.files.length);
  });

  it('parses git worktree list --porcelain output accurately', () => {
    const sample = [
      'worktree F:/Eigen/Kubernetes/k8s-kustomize-erp',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/master',
      '',
      'worktree F:/Eigen/Kubernetes/k8s-kustomize-erp-wt',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'locked holding for review',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');

    const parsed = parseWorktreeListPorcelain(
      sample,
      'F:/Eigen/Kubernetes/k8s-kustomize-erp',
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      path: 'F:/Eigen/Kubernetes/k8s-kustomize-erp',
      name: 'k8s-kustomize-erp',
      branch: 'master',
      isMain: true,
      current: true,
      locked: false,
      prunable: false,
      detached: false,
    });
    expect(parsed[1]).toMatchObject({
      path: 'F:/Eigen/Kubernetes/k8s-kustomize-erp-wt',
      name: 'k8s-kustomize-erp-wt',
      detached: true,
      locked: true,
      lockReason: 'holding for review',
      prunable: true,
      pruneReason: 'gitdir file points to non-existent location',
      isMain: false,
      current: false,
    });
  });

  it('adds, lists, locks, unlocks, removes, and prunes git worktrees', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'morse-wt-parent-'));
    tempDirs.push(parent);

    const repo = join(parent, 'main-repo');
    await mkdir(repo, { recursive: true });
    const init = await gitExec(['init', '-b', 'main'], repo);
    if (!init.ok) {
      await gitExec(['init'], repo);
      await gitExec(['checkout', '-b', 'main'], repo);
    }
    await gitExec(['config', 'user.name', 'Morse Test'], repo);
    await gitExec(['config', 'user.email', 'morse@example.com'], repo);
    await gitExec(['config', 'commit.gpgsign', 'false'], repo);
    await writeFile(join(repo, 'README.md'), 'init\n', 'utf8');
    await stageGitPaths(repo, ['README.md']);
    await commitGit(repo, 'initial');

    const initial = await getGitWorktrees(repo);
    expect(initial.isRepo).toBe(true);
    expect(initial.worktrees).toHaveLength(1);
    expect(initial.worktrees[0]).toMatchObject({
      branch: 'main',
      isMain: true,
      current: true,
    });

    const wtPath = join(parent, 'feature-wt');
    const added = await addGitWorktree(repo, {
      path: wtPath,
      branch: 'feat/wt-test',
      createBranch: true,
    });
    expect(added.ok).toBe(true);

    const afterAdd = await getGitWorktrees(repo);
    expect(afterAdd.worktrees).toHaveLength(2);
    expect(afterAdd.worktrees[1]).toMatchObject({
      name: 'feature-wt',
      branch: 'feat/wt-test',
      isMain: false,
      current: false,
      locked: false,
    });

    // Lock and unlock the linked worktree
    const locked = await lockGitWorktree(repo, wtPath, 'in use');
    expect(locked.ok).toBe(true);
    const whileLocked = await getGitWorktrees(repo);
    expect(whileLocked.worktrees[1]?.locked).toBe(true);
    expect(whileLocked.worktrees[1]?.lockReason).toBe('in use');

    // Main worktree cannot be locked or removed
    const lockMain = await lockGitWorktree(repo, repo);
    expect(lockMain.ok).toBe(false);
    const removeMain = await removeGitWorktree(repo, repo, true);
    expect(removeMain.ok).toBe(false);

    const unlocked = await unlockGitWorktree(repo, wtPath);
    expect(unlocked.ok).toBe(true);

    // Dirty removal requires force
    await writeFile(join(wtPath, 'README.md'), 'dirty\n', 'utf8');
    const removeFail = await removeGitWorktree(repo, wtPath, false);
    expect(removeFail.ok).toBe(false);
    const removeOk = await removeGitWorktree(repo, wtPath, true);
    expect(removeOk.ok).toBe(true);

    const pruned = await pruneGitWorktrees(repo);
    expect(pruned.ok).toBe(true);

    const final = await getGitWorktrees(repo);
    expect(final.worktrees).toHaveLength(1);
  });
});
