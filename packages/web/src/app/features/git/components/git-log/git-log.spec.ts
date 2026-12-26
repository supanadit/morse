import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { GitReposService } from '@features/git/services/git-repos.service';
import { GitLog, type OpenCommitFileEvent } from './git-log';

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('GitLog component', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('loads commits & branch tree, filters commits, expands changed files, and emits openCommitFile', async () => {
    await TestBed.configureTestingModule({
      imports: [GitLog],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();

    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(GitLog);
    const opened: OpenCommitFileEvent[] = [];
    fixture.componentInstance.openCommitFile.subscribe((e) => opened.push(e));

    fixture.componentRef.setInput('cwd', '/repo');
    fixture.detectChanges();

    http
      .expectOne('/api/workspace/git-log?cwd=/repo&max=150&skip=0')
      .flush({
        isRepo: true,
        branch: 'feat/angular-frontend',
        hasMore: false,
        commits: [
          {
            hash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
            shortHash: 'aaaa111',
            parents: ['bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222'],
            refs: ['HEAD -> feat/angular-frontend'],
            author: 'Supan Adit Pratama',
            authorEmail: 'supan@example.com',
            date: '2026-11-29T12:00:00Z',
            subject: 'feat(mcp): expose library over MCP',
            body: 'Detailed MCP notes.',
          },
          {
            hash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
            shortHash: 'bbbb222',
            parents: [],
            refs: ['main'],
            author: 'Ada Lovelace',
            date: '2026-11-20T10:00:00Z',
            subject: 'chore: initial setup',
          },
        ],
      });

    http.expectOne('/api/workspace/git-branches?cwd=/repo').flush({
      isRepo: true,
      current: 'feat/angular-frontend',
      local: ['main', 'feat/angular-frontend'],
      remote: ['origin/main'],
      tags: ['v1.0.0'],
    });

    await flush();
    fixture.detectChanges();

    // First commit auto-selected and its changed files fetched.
    http
      .expectOne(
        '/api/workspace/git-commit-files?cwd=/repo&hash=aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
      )
      .flush({
        isRepo: true,
        hash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
        files: [
          { path: 'app/Config/PublicRoutes.php', status: 'M ' },
          { path: 'app/Domain/ApiKey.php', status: 'A ' },
        ],
      });

    await flush();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.gl-commit-row').length).toBe(2);
    expect(el.textContent).toContain('feat(mcp): expose library over MCP');
    expect(el.textContent).toContain('Detailed MCP notes.');
    expect(el.textContent).toContain('2 files');

    // Click changed file -> emits openCommitFile with path & commitHash.
    const fileButtons = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.gl-file-row:not(.folder)'),
    );
    expect(fileButtons.length).toBe(2);
    fileButtons[0]?.click();
    expect(opened).toEqual([
      {
        path: 'app/Config/PublicRoutes.php',
        commitHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
      },
    ]);

    // Filter commits by text.
    const search = el.querySelector<HTMLInputElement>('.gl-filter-query');
    search!.value = 'initial';
    search!.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelectorAll('.gl-commit-row').length).toBe(1);

    http.verify();
  });

  it('auto-selects the first dirty repo in a multi-repo parent workspace and lets user switch repos', async () => {
    await TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();

    const http = TestBed.inject(HttpTestingController);
    const repos = TestBed.inject(GitReposService);

    const pending = repos.setWorkspaceCwd('/erp-system');
    http.expectOne('/api/workspace/git-repos?cwd=/erp-system').flush({
      isRepo: true,
      repos: [
        {
          path: 'erp-alpha',
          root: '/erp-system/erp-alpha',
          name: 'erp-alpha',
          current: false,
          branch: 'master',
          changedCount: 0,
        },
        {
          path: 'be-erp-airway-calculation',
          root: '/erp-system/be-erp-airway-calculation',
          name: 'be-erp-airway-calculation',
          current: false,
          branch: 'master',
          changedCount: 2,
        },
      ],
    });
    await pending;

    expect(repos.isMultiRepo()).toBe(true);
    expect(repos.totalChangedCount()).toBe(2);
    expect(repos.activeRepo()?.name).toBe('be-erp-airway-calculation');
    expect(repos.activeRepoCwd()).toBe('/erp-system/be-erp-airway-calculation');

    repos.selectRepo('/erp-system/erp-alpha');
    expect(repos.activeRepo()?.name).toBe('erp-alpha');
    expect(repos.activeRepoCwd()).toBe('/erp-system/erp-alpha');

    http.verify();
  });
});
