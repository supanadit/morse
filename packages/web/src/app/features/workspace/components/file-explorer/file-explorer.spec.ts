import { TestBed } from '@angular/core/testing';
import type { GitStatus, WorkspaceDirListing } from '@morse/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import {
  dirStatusByPath,
  formatDirChangeSummary,
  type ChangeKind,
} from '@shared/domain/git-status';
import { WorkspaceTabsService } from '@features/workspace/services/workspace-tabs.service';
import { WorkspaceChangesService } from '@features/workspace/services/workspace-changes.service';
import { FileExplorer } from './file-explorer';

describe('dirStatusByPath', () => {
  it('propagates change counts and dominant kind to every ancestor without prefix leaks', () => {
    const fileStatuses = new Map<string, ChangeKind>([
      ['README.md', 'M'],
      ['internal/repository/disk/config.go', 'M'],
      ['internal/repository/disk/new.go', 'U'],
      ['internal/service/delete.go', 'D'],
      ['internal-tools/helper.go', 'A'],
    ]);

    const result = dirStatusByPath(fileStatuses);

    expect(result.has('')).toBe(false);
    expect(result.get('internal')).toEqual({
      count: 3,
      dominantKind: 'D',
      counts: { M: 1, U: 1, D: 1 },
      files: [
        'internal/repository/disk/config.go',
        'internal/repository/disk/new.go',
        'internal/service/delete.go',
      ],
    });
    expect(result.get('internal/repository')).toEqual({
      count: 2,
      dominantKind: 'M',
      counts: { M: 1, U: 1 },
      files: [
        'internal/repository/disk/config.go',
        'internal/repository/disk/new.go',
      ],
    });
    expect(result.get('internal-tools')).toEqual({
      count: 1,
      dominantKind: 'A',
      counts: { A: 1 },
      files: ['internal-tools/helper.go'],
    });
  });

  it('orders dominant kind strictly as C > D > M > R > A > U', () => {
    const withConflict = dirStatusByPath(
      new Map<string, ChangeKind>([
        ['src/u.ts', 'U'],
        ['src/a.ts', 'A'],
        ['src/r.ts', 'R'],
        ['src/m.ts', 'M'],
        ['src/d.ts', 'D'],
        ['src/c.ts', 'C'],
      ]),
    );
    expect(withConflict.get('src')?.dominantKind).toBe('C');

    const withUntrackedOnly = dirStatusByPath(
      new Map<string, ChangeKind>([['src/u.ts', 'U']]),
    );
    expect(withUntrackedOnly.get('src')?.dominantKind).toBe('U');
  });
});

describe('formatDirChangeSummary', () => {
  it('formats breakdown, relative paths, and overflow count', () => {
    const fileStatuses = new Map<string, ChangeKind>([
      ['internal/a.go', 'M'],
      ['internal/sub/b.go', 'M'],
      ['internal/sub/c.go', 'U'],
    ]);
    const summary = dirStatusByPath(fileStatuses).get('internal')!;
    const tooltip = formatDirChangeSummary('internal', summary, fileStatuses, 2);

    expect(tooltip).toBe(
      [
        'internal — 3 changed files (2M, 1U)',
        '• a.go (M)',
        '• sub/b.go (M)',
        '… and 1 more',
      ].join('\n'),
    );
  });
});

describe('FileExplorer', () => {
  let listings: Record<string, WorkspaceDirListing>;
  let gitStatus: GitStatus;
  let apiMock: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    window.localStorage?.clear?.();
    listings = {
      '': {
        path: '',
        entries: [
          { name: 'internal', path: 'internal', kind: 'dir' },
          { name: 'docs', path: 'docs', kind: 'dir' },
          { name: 'README.md', path: 'README.md', kind: 'file' },
        ],
      },
      internal: {
        path: 'internal',
        entries: [{ name: 'repository', path: 'internal/repository', kind: 'dir' }],
      },
      'internal/repository': {
        path: 'internal/repository',
        entries: [{ name: 'config.go', path: 'internal/repository/config.go', kind: 'file' }],
      },
    };
    gitStatus = {
      isRepo: true,
      branch: 'main',
      files: [
        { path: 'internal/repository/config.go', status: ' M' },
        { path: 'internal/repository/doctor.go', status: '??' },
      ],
    };
    apiMock = {
      listDir: vi.fn().mockImplementation(async (_cwd: string, path: string) => {
        return listings[path] ?? { path, entries: [] };
      }),
      gitStatus: vi.fn().mockImplementation(async () => gitStatus),
      listFiles: vi.fn().mockResolvedValue({
        cwd: '/repo',
        files: [
          'internal/repository/config.go',
          'internal/repository/doctor.go',
          'docs/guide.md',
          'README.md',
        ],
      }),
    };

    TestBed.configureTestingModule({
      imports: [FileExplorer],
      providers: [{ provide: WorkspaceApiService, useValue: apiMock }],
    });
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  }

  it('shows count badge, dominant kind, and tooltip on collapsed directories with changes', async () => {
    const fixture = TestBed.createComponent(FileExplorer);
    fixture.componentRef.setInput('cwd', '/repo');
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const rows = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-row'),
    ) as HTMLElement[];
    const internalRow = rows.find((r) => r.textContent?.includes('internal'))!;
    const docsRow = rows.find((r) => r.textContent?.includes('docs'))!;

    expect(internalRow.classList.contains('has-changes')).toBe(true);
    expect(internalRow.getAttribute('data-change-kind')).toBe('M');
    expect(internalRow.querySelector('.fe-dir-badge')?.textContent?.trim()).toBe('2');
    expect(internalRow.getAttribute('title')).toContain('2 changed files (1M, 1U)');
    expect(internalRow.getAttribute('title')).toContain('repository/config.go (M)');

    expect(docsRow.classList.contains('has-changes')).toBe(false);
    expect(docsRow.querySelector('.fe-dir-badge')).toBeNull();
  });

  it('switches an expanded dirty folder to a subtle dot while collapsed children keep their count badge', async () => {
    const fixture = TestBed.createComponent(FileExplorer);
    fixture.componentRef.setInput('cwd', '/repo');
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const internalRow = fixture.nativeElement.querySelector('.fe-row') as HTMLElement;
    internalRow.click();
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const rows = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-row'),
    ) as HTMLElement[];
    const updatedInternal = rows[0]!;
    const repositoryRow = rows[1]!;

    expect(updatedInternal.getAttribute('aria-expanded')).toBe('true');
    expect(updatedInternal.querySelector('.fe-dir-badge')).toBeNull();
    expect(updatedInternal.querySelector('.fe-dir-dot')).not.toBeNull();

    expect(repositoryRow.getAttribute('aria-expanded')).toBe('false');
    expect(repositoryRow.querySelector('.fe-dir-badge')?.textContent?.trim()).toBe('2');
  });

  it('filters to changed files only and combines with search query', async () => {
    const fixture = TestBed.createComponent(FileExplorer);
    fixture.componentRef.setInput('cwd', '/repo');
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const filterBtn = fixture.nativeElement.querySelector(
      '.fe-filter-btn',
    ) as HTMLButtonElement;
    expect(filterBtn.textContent?.trim()).toBe('2');

    filterBtn.click();
    fixture.detectChanges();

    let matchRows = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-match'),
    ) as HTMLElement[];
    expect(matchRows).toHaveLength(2);
    expect(matchRows[0]?.textContent).toContain('config.go');
    expect(matchRows[0]?.querySelector('.fe-badge')?.textContent?.trim()).toBe('M');
    expect(matchRows[1]?.textContent).toContain('doctor.go');
    expect(matchRows[1]?.querySelector('.fe-badge')?.textContent?.trim()).toBe('U');

    const input = fixture.nativeElement.querySelector('.fe-search') as HTMLInputElement;
    input.value = 'doctor';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    matchRows = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-match'),
    ) as HTMLElement[];
    expect(matchRows).toHaveLength(1);
    expect(matchRows[0]?.textContent).toContain('doctor.go');
  });

  it('shows empty state when changes-only is enabled on a clean workspace and resets on cwd change', async () => {
    gitStatus = { isRepo: true, branch: 'main', files: [] };
    const fixture = TestBed.createComponent(FileExplorer);
    const tabs = TestBed.inject(WorkspaceTabsService);
    tabs.setGitStatus('/repo', gitStatus);

    fixture.componentRef.setInput('cwd', '/repo');
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const filterBtn = fixture.nativeElement.querySelector(
      '.fe-filter-btn',
    ) as HTMLButtonElement;
    filterBtn.click();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.fe-empty')?.textContent?.trim()).toBe(
      'No changed files.',
    );

    fixture.componentRef.setInput('cwd', '/other');
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    expect(filterBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('aggregates git changes across multiple nested repositories and reacts to git-status events', async () => {
    const parent = '/containers';
    listings = {
      '': {
        path: '',
        entries: [
          { name: 'container-docs', path: 'container-docs', kind: 'dir' },
          { name: 'container-examples', path: 'container-examples', kind: 'dir' },
          { name: 'container-landing', path: 'container-landing', kind: 'dir' },
          { name: 'AGENTS.md', path: 'AGENTS.md', kind: 'file' },
        ],
      },
      'container-docs': {
        path: 'container-docs',
        entries: [
          { name: 'app', path: 'container-docs/app', kind: 'dir' },
        ],
      },
      'container-docs/app': {
        path: 'container-docs/app',
        entries: [
          { name: 'content.php', path: 'container-docs/app/content.php', kind: 'file' },
        ],
      },
    };

    let docsDirty = true;
    const statusByRepo = (): Record<string, GitStatus> => ({
      [parent]: { isRepo: false, files: [] },
      [`${parent}/container-docs`]: {
        isRepo: true,
        branch: 'main',
        files: docsDirty
          ? [
              { path: 'app/content.php', status: ' M' },
              { path: 'daloradius.md', status: '??' },
              { path: 'freeradius.md', status: '??' },
            ]
          : [],
      },
      [`${parent}/container-examples`]: {
        isRepo: true,
        branch: 'feat/volume',
        files: [
          { path: 'docker-compose.yml', status: 'D ' },
          { path: 'README.md', status: ' M' },
        ],
      },
      [`${parent}/container-landing`]: {
        isRepo: true,
        branch: 'main',
        files: [],
      },
    });

    apiMock['gitRepos'] = vi.fn().mockImplementation(async () => ({
      isRepo: true,
      repos: [
        {
          path: 'container-docs',
          root: `${parent}/container-docs`,
          name: 'container-docs',
          current: false,
          branch: 'main',
          changedCount: docsDirty ? 3 : 0,
        },
        {
          path: 'container-examples',
          root: `${parent}/container-examples`,
          name: 'container-examples',
          current: false,
          branch: 'feat/volume',
          changedCount: 2,
        },
        {
          path: 'container-landing',
          root: `${parent}/container-landing`,
          name: 'container-landing',
          current: false,
          branch: 'main',
          changedCount: 0,
        },
      ],
    }));
    apiMock['gitStatus'] = vi
      .fn()
      .mockImplementation(
        async (cwd: string) =>
          statusByRepo()[cwd] ?? { isRepo: false, files: [] },
      );

    const fixture = TestBed.createComponent(FileExplorer);
    fixture.componentRef.setInput('cwd', parent);
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    // Clean repo is not fetched individually.
    expect(apiMock['gitStatus']).not.toHaveBeenCalledWith(
      `${parent}/container-landing`,
    );

    const rows = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-row'),
    ) as HTMLElement[];
    const docsRow = rows.find((r) => r.textContent?.includes('container-docs'))!;
    const examplesRow = rows.find((r) =>
      r.textContent?.includes('container-examples'),
    )!;
    const landingRow = rows.find((r) =>
      r.textContent?.includes('container-landing'),
    )!;

    expect(docsRow.querySelector('.fe-dir-badge')?.textContent?.trim()).toBe('3');
    expect(docsRow.getAttribute('data-change-kind')).toBe('M');
    expect(examplesRow.querySelector('.fe-dir-badge')?.textContent?.trim()).toBe(
      '2',
    );
    expect(examplesRow.getAttribute('data-change-kind')).toBe('D');
    expect(landingRow.querySelector('.fe-dir-badge')).toBeNull();

    const filterBtn = fixture.nativeElement.querySelector(
      '.fe-filter-btn',
    ) as HTMLButtonElement;
    expect(filterBtn.textContent?.trim()).toBe('5');

    filterBtn.click();
    fixture.detectChanges();

    const matches = Array.from(
      fixture.nativeElement.querySelectorAll('.fe-match'),
    ) as HTMLElement[];
    expect(matches).toHaveLength(5);
    expect(matches.some((m) => m.textContent?.includes('content.php'))).toBe(true);
    expect(matches.some((m) => m.textContent?.includes('docker-compose.yml'))).toBe(
      true,
    );

    // Live git-status event (without fs scope) refreshes aggregated counts.
    docsDirty = false;
    const changes = TestBed.inject(WorkspaceChangesService);
    changes.notify({ cwd: parent, scopes: ['git-status'] });
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    expect(filterBtn.textContent?.trim()).toBe('2');
  });
});
