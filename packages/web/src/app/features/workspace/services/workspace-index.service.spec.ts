import { TestBed } from '@angular/core/testing';
import type { GitRepoInfo, GitRepos, GitStatus } from '@morse/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { GitReposService } from '@features/git/services/git-repos.service';
import {
  isSameOrDescendantCwd,
  workspaceChangeMatches,
} from './workspace-changes.service';
import {
  WorkspaceIndexService,
  aggregateStatusByPath,
  resolveRepoTargetForRepos,
} from './workspace-index.service';
import { WorkspaceTabsService } from './workspace-tabs.service';

describe('workspace multi-repo git helpers', () => {
  const repos: GitRepoInfo[] = [
    { path: '', root: '/mono', name: 'mono', current: true, changedCount: 1 },
    {
      path: 'container-docs',
      root: '/mono/container-docs',
      name: 'container-docs',
      current: false,
      changedCount: 2,
    },
    {
      path: 'container-docs-v2',
      root: '/mono/container-docs-v2',
      name: 'container-docs-v2',
      current: false,
      changedCount: 1,
    },
  ];

  it('resolves owning repo using longest segment-boundary prefix', () => {
    expect(resolveRepoTargetForRepos('/mono', 'README.md', repos)).toEqual({
      cwd: '/mono',
      path: 'README.md',
    });
    expect(
      resolveRepoTargetForRepos('/mono', 'container-docs/app/content.php', repos),
    ).toEqual({
      cwd: '/mono/container-docs',
      path: 'app/content.php',
    });
    expect(
      resolveRepoTargetForRepos('/mono', 'container-docs-v2/index.ts', repos),
    ).toEqual({
      cwd: '/mono/container-docs-v2',
      path: 'index.ts',
    });
    // Repo directory itself belongs to the parent scope, not an empty repo path.
    expect(
      resolveRepoTargetForRepos('/mono', 'container-docs', repos),
    ).toEqual({
      cwd: '/mono',
      path: 'container-docs',
    });
  });

  it('aggregates root and nested repo statuses without collisions or prefix leaks', () => {
    const statusMap = new Map<string, GitStatus>([
      [
        '/mono',
        {
          isRepo: true,
          files: [{ path: 'AGENTS.md', status: ' M' }],
        },
      ],
      [
        '/mono/container-docs',
        {
          isRepo: true,
          files: [
            { path: 'app/content.php', status: ' M' },
            { path: 'content/daloradius.md', status: '??' },
          ],
        },
      ],
      [
        '/mono/container-docs-v2',
        {
          isRepo: true,
          files: [{ path: 'index.ts', status: 'D ' }],
        },
      ],
    ]);

    const merged = aggregateStatusByPath('/mono', statusMap, repos);
    expect([...merged.entries()]).toEqual([
      ['AGENTS.md', 'M'],
      ['container-docs/app/content.php', 'M'],
      ['container-docs/content/daloradius.md', 'U'],
      ['container-docs-v2/index.ts', 'D'],
    ]);
  });

  it('matches child repo cwds against parent workspace change events on segment boundaries', () => {
    expect(isSameOrDescendantCwd('/containers/container-docs', '/containers')).toBe(
      true,
    );
    expect(
      isSameOrDescendantCwd('/containers/container-docs/', '/containers\\'),
    ).toBe(true);
    expect(isSameOrDescendantCwd('/containers-extra/app', '/containers')).toBe(
      false,
    );
    expect(
      workspaceChangeMatches(
        { cwd: '/containers', scopes: ['git-status'] },
        '/containers/container-docs',
        'git-status',
      ),
    ).toBe(true);
    expect(
      workspaceChangeMatches(
        { cwd: '/containers', scopes: ['fs'] },
        '/containers/container-docs',
        'git-status',
      ),
    ).toBe(false);
  });
});

describe('WorkspaceIndexService & WorkspaceTabsService multi-repo integration', () => {
  let repoList: GitRepoInfo[];
  let statuses: Record<string, GitStatus>;
  let apiMock: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    repoList = [
      {
        path: 'container-docs',
        root: '/containers/container-docs',
        name: 'container-docs',
        current: false,
        branch: 'main',
        changedCount: 2,
      },
      {
        path: 'container-landing',
        root: '/containers/container-landing',
        name: 'container-landing',
        current: false,
        branch: 'main',
        changedCount: 0,
      },
    ];
    statuses = {
      '/containers': { isRepo: false, files: [] },
      '/containers/container-docs': {
        isRepo: true,
        branch: 'main',
        files: [
          { path: 'app/content.php', status: ' M' },
          { path: 'content/new.md', status: '??' },
        ],
      },
      '/containers/container-landing': {
        isRepo: true,
        branch: 'main',
        files: [],
      },
    };
    apiMock = {
      gitRepos: vi.fn().mockImplementation(
        async (): Promise<GitRepos> => ({
          isRepo: repoList.length > 0,
          repos: repoList,
        }),
      ),
      gitStatus: vi.fn().mockImplementation(
        async (cwd: string): Promise<GitStatus> =>
          statuses[cwd] ?? { isRepo: false, files: [] },
      ),
      readFile: vi.fn().mockResolvedValue({
        path: 'app/content.php',
        content: '<?php echo 1;\n',
        size: 14,
        binary: false,
        truncated: false,
      }),
      gitDiff: vi.fn().mockResolvedValue({
        path: 'app/content.php',
        diff: '@@ -1 +1 @@\n-<?php echo 0;\n+<?php echo 1;\n',
      }),
    };

    TestBed.configureTestingModule({
      providers: [{ provide: WorkspaceApiService, useValue: apiMock }],
    });
  });

  it('fetches only dirty repos and clears stale entries when a repo becomes clean', async () => {
    const index = TestBed.inject(WorkspaceIndexService);
    const tabs = TestBed.inject(WorkspaceTabsService);

    await tabs.refreshWorkspaceGitStatus('/containers', { ensureRepos: true });

    expect(apiMock['gitStatus']).toHaveBeenCalledTimes(1);
    expect(apiMock['gitStatus']).toHaveBeenCalledWith(
      '/containers/container-docs',
    );
    expect(index.statusMapFor('/containers').get('container-docs/app/content.php')).toBe(
      'M',
    );
    expect(index.statusMapFor('/containers').get('container-docs/content/new.md')).toBe(
      'U',
    );
    // Querying a different workspace never leaks the active workspace's repos.
    expect(index.statusMapFor('/other-workspace').size).toBe(0);

    // Open a tab via parent workspace cwd + prefixed path, load its diff from owning repo.
    const tab = tabs.openFile('/containers', 'container-docs/app/content.php', {
      mode: 'unified',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(apiMock['gitDiff']).toHaveBeenCalledWith(
      '/containers/container-docs',
      'app/content.php',
      undefined,
    );
    expect(tabs.getTab(tab.id)?.diff).toContain('+<?php echo 1;');

    // Now container-docs becomes clean; refresh clears badge AND stale tab.diff without refetching it.
    apiMock['gitStatus'].mockClear();
    repoList = repoList.map((r) => ({ ...r, changedCount: 0 }));
    await tabs.refreshWorkspaceGitStatus('/containers', { refreshRepos: true });

    expect(apiMock['gitStatus']).not.toHaveBeenCalled();
    expect(index.statusMapFor('/containers').size).toBe(0);
    expect(tabs.getTab(tab.id)?.diff).toBeUndefined();
  });

  it('treats a single nested repo inside a non-repo parent as nested rather than root', async () => {
    repoList = [
      {
        path: 'only-repo',
        root: '/containers/only-repo',
        name: 'only-repo',
        current: false,
        branch: 'main',
        changedCount: 1,
      },
    ];
    statuses['/containers/only-repo'] = {
      isRepo: true,
      branch: 'main',
      files: [{ path: 'src/app.ts', status: ' M' }],
    };

    const index = TestBed.inject(WorkspaceIndexService);
    const gitRepos = TestBed.inject(GitReposService);
    await index.refreshWorkspaceGitStatus('/containers', { ensureRepos: true });

    expect(gitRepos.isMultiRepo()).toBe(false);
    expect(index.statusMapFor('/containers').get('only-repo/src/app.ts')).toBe(
      'M',
    );
    expect(index.fileChangeKindFor('/containers', 'only-repo/src/app.ts')).toBe(
      'M',
    );
  });
});
