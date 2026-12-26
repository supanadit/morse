import { TestBed } from '@angular/core/testing';
import type { GitBranches, GitStatus, GitSync } from '@morse/protocol';
import { vi } from 'vitest';
import { GitPanelService } from '@features/git/services/git-panel.service';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { partitionGitChanges } from '@features/git/utils/git-status';
import { GitPanel } from './git-panel';

describe('partitionGitChanges', () => {
  it('partitions staged, unstaged, mixed MM, untracked, and conflicted paths', () => {
    const result = partitionGitChanges([
      { path: 'src/a.ts', status: 'M ' },
      { path: 'src/b.ts', status: ' M' },
      { path: 'src/both.ts', status: 'MM' },
      { path: 'src/new.ts', status: '??' },
      { path: 'src/conflict.ts', status: 'UU' },
    ]);

    expect(result.staged.map((r) => `${r.path}:${r.kind}`)).toEqual([
      'src/a.ts:M',
      'src/both.ts:M',
    ]);
    expect(result.unstaged.map((r) => `${r.path}:${r.kind}`)).toEqual([
      'src/b.ts:M',
      'src/both.ts:M',
      'src/conflict.ts:C',
      'src/new.ts:U',
    ]);
  });

  it('filters paths case-insensitively', () => {
    const result = partitionGitChanges(
      [
        { path: 'packages/web/App.ts', status: 'M ' },
        { path: 'packages/server/main.ts', status: ' M' },
      ],
      'app',
    );
    expect(result.staged.map((r) => r.path)).toEqual(['packages/web/App.ts']);
    expect(result.unstaged).toEqual([]);
  });
});

describe('GitPanel', () => {
  let mockStatus: GitStatus;
  let mockBranches: GitBranches;
  let mockSync: GitSync;
  let apiMock: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    mockStatus = {
      isRepo: true,
      branch: 'main',
      files: [
        { path: 'src/staged.ts', status: 'M ' },
        { path: 'src/unstaged.ts', status: ' M' },
      ],
    };
    mockBranches = {
      isRepo: true,
      current: 'main',
      local: ['main', 'feat/ui'],
      remote: ['origin/main'],
      tags: ['v1.0.0'],
    };
    mockSync = {
      isRepo: true,
      branch: 'main',
      upstream: 'origin/main',
      ahead: 1,
      behind: 0,
    };

    apiMock = {
      gitStatus: vi.fn().mockImplementation(async () => mockStatus),
      gitBranches: vi.fn().mockImplementation(async () => mockBranches),
      gitSync: vi.fn().mockImplementation(async () => mockSync),
      gitStage: vi.fn().mockImplementation(async (_cwd: string, paths: string[]) => {
        mockStatus = {
          ...mockStatus,
          files: mockStatus.files.map((f) =>
            paths.includes(f.path) ? { ...f, status: 'M ' } : f,
          ),
        };
        return mockStatus;
      }),
      gitUnstage: vi.fn().mockImplementation(async (_cwd: string, paths: string[]) => {
        mockStatus = {
          ...mockStatus,
          files: mockStatus.files.map((f) =>
            paths.includes(f.path) ? { ...f, status: ' M' } : f,
          ),
        };
        return mockStatus;
      }),
      gitCommit: vi.fn().mockImplementation(async () => {
        mockStatus = {
          ...mockStatus,
          files: mockStatus.files.filter((f) => f.status[0] === ' '),
        };
        return { ok: true };
      }),
      gitCheckout: vi
        .fn()
        .mockImplementation(async (_cwd: string, branch: string, create: boolean) => {
          if (create && !mockBranches.local.includes(branch)) {
            mockBranches = {
              ...mockBranches,
              current: branch,
              local: [...mockBranches.local, branch],
            };
          } else {
            mockBranches = { ...mockBranches, current: branch };
          }
          mockStatus = { ...mockStatus, branch };
          return { ok: true };
        }),
      gitPull: vi.fn().mockImplementation(async () => ({ ok: true, sync: mockSync })),
      gitPush: vi.fn().mockImplementation(async () => ({ ok: true, sync: mockSync })),
      listFiles: vi.fn().mockResolvedValue({ cwd: '/repo', files: [], truncated: false }),
      readFile: vi.fn(),
      gitDiff: vi.fn(),
    };

    TestBed.configureTestingModule({
      imports: [GitPanel],
      providers: [{ provide: WorkspaceApiService, useValue: apiMock }],
    });
  });

  async function flushMicrotasks(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  }

  it('loads staged/unstaged changes, stages a file, commits, and switches/creates branches', async () => {
    const fixture = TestBed.createComponent(GitPanel);
    fixture.componentRef.setInput('cwd', '/repo');
    const opened: string[] = [];
    fixture.componentInstance.openFile.subscribe((p) => opened.push(p));

    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.gp-branch-name')?.textContent?.trim()).toBe('main');

    // Both Staged Changes and Changes sections render
    const labels = [...host.querySelectorAll('.gcl-label')].map((el) =>
      el.textContent?.trim(),
    );
    expect(labels).toEqual(['Staged Changes', 'Changes']);

    // Clicking a file row emits openFile
    const openBtn = host.querySelector('.gcl-open') as HTMLButtonElement;
    openBtn.click();
    expect(opened).toEqual(['src/staged.ts']);

    // Checking an unstaged file calls gitStage
    const unstagedCheck = host.querySelector(
      'input[aria-label="Stage src/unstaged.ts"]',
    ) as HTMLInputElement;
    unstagedCheck.checked = true;
    unstagedCheck.dispatchEvent(new Event('change'));
    await flushMicrotasks();
    fixture.detectChanges();
    expect(apiMock['gitStage']).toHaveBeenCalledWith('/repo', ['src/unstaged.ts']);

    // Enter commit message and submit
    const textarea = host.querySelector('.gp-commit-input') as HTMLTextAreaElement;
    textarea.value = 'feat: add git sidebar';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const commitBtn = host.querySelector('.gp-commit-btn') as HTMLButtonElement;
    expect(commitBtn.disabled).toBe(false);
    commitBtn.click();
    await flushMicrotasks();
    fixture.detectChanges();
    expect(apiMock['gitCommit']).toHaveBeenCalledWith(
      '/repo',
      'feat: add git sidebar',
      false,
    );

    // Open branch picker and switch to feat/ui
    const branchBtn = host.querySelector('.gp-branch-btn') as HTMLButtonElement;
    branchBtn.click();
    await flushMicrotasks();
    fixture.detectChanges();

    const branchRows = [...host.querySelectorAll('.gbp-row')] as HTMLButtonElement[];
    const featBtn = branchRows.find((b) => b.textContent?.includes('feat/ui'));
    expect(featBtn).toBeTruthy();
    featBtn!.click();
    await flushMicrotasks();
    fixture.detectChanges();
    expect(apiMock['gitCheckout']).toHaveBeenCalledWith('/repo', 'feat/ui', false);
    expect(host.querySelector('.gp-branch-name')?.textContent?.trim()).toBe('feat/ui');

    // Click '+' to create a new branch
    const newBranchBtn = host.querySelector('.gp-new-branch-btn') as HTMLButtonElement;
    newBranchBtn.click();
    await flushMicrotasks();
    fixture.detectChanges();

    const createInput = host.querySelector(
      'input[aria-label="New branch name"]',
    ) as HTMLInputElement;
    createInput.value = 'feat/new-branch';
    createInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const createBtn = host.querySelector('.gbp-primary') as HTMLButtonElement;
    createBtn.click();
    await flushMicrotasks();
    fixture.detectChanges();
    expect(apiMock['gitCheckout']).toHaveBeenCalledWith(
      '/repo',
      'feat/new-branch',
      true,
    );
    expect(host.querySelector('.gp-branch-name')?.textContent?.trim()).toBe(
      'feat/new-branch',
    );
  });

  it('surfaces git commit refusal message without clearing draft', async () => {
    apiMock['gitCommit'].mockResolvedValueOnce({
      ok: false,
      message: 'Nothing is staged to commit. Stage a change first.',
    });
    const git = TestBed.inject(GitPanelService);
    await git.load('/repo');
    git.setCommitMessage('wip');
    const ok = await git.commit();
    expect(ok).toBe(false);
    expect(git.error()).toBe('Nothing is staged to commit. Stage a change first.');
    expect(git.commitMessage()).toBe('wip');
  });
});
