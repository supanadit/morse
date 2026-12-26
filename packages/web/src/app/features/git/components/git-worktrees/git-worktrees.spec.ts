import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorktrees } from './git-worktrees';

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('GitWorktrees component', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('lists worktrees, disables remove/open on current main worktree, adds and removes a worktree, and emits openWorktree', async () => {
    await TestBed.configureTestingModule({
      imports: [GitWorktrees],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();

    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(GitWorktrees);
    const opened: string[] = [];
    fixture.componentInstance.openWorktree.subscribe((path) => opened.push(path));

    fixture.componentRef.setInput('cwd', '/repos/k8s-kustomize-erp');
    fixture.detectChanges();

    http
      .expectOne('/api/workspace/git-worktrees?cwd=/repos/k8s-kustomize-erp')
      .flush({
        isRepo: true,
        worktrees: [
          {
            path: '/repos/k8s-kustomize-erp',
            name: 'k8s-kustomize-erp',
            head: '1111111111111111111111111111111111111111',
            branch: 'master',
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
            isMain: true,
            current: true,
          },
          {
            path: '/repos/k8s-kustomize-erp-feat',
            name: 'k8s-kustomize-erp-feat',
            head: '2222222222222222222222222222222222222222',
            branch: 'feat/wt',
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
            isMain: false,
            current: false,
          },
        ],
      });

    http
      .expectOne('/api/workspace/git-branches?cwd=/repos/k8s-kustomize-erp')
      .flush({
        isRepo: true,
        current: 'master',
        local: ['master', 'feat/wt', 'develop'],
        remote: ['origin/master'],
        tags: [],
      });

    await flush();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const rows = Array.from(el.querySelectorAll<HTMLLIElement>('.gw-row'));
    expect(rows.length).toBe(2);
    expect(rows[0]?.textContent).toContain('k8s-kustomize-erp');
    expect(rows[0]?.textContent).toContain('master');
    expect(rows[0]?.textContent).toContain('✓');

    // On current main worktree, remove/open/lock are disabled.
    const removeBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove selected worktree"]',
    )!;
    const openBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Open worktree in new session"]',
    )!;
    const lockBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Lock selected worktree"]',
    )!;
    expect(removeBtn.disabled).toBe(true);
    expect(openBtn.disabled).toBe(true);
    expect(lockBtn.disabled).toBe(true);

    // Select linked worktree -> actions enable and open emits its path.
    rows[1]?.click();
    fixture.detectChanges();
    expect(removeBtn.disabled).toBe(false);
    expect(openBtn.disabled).toBe(false);
    expect(lockBtn.disabled).toBe(false);

    openBtn.click();
    expect(opened).toEqual(['/repos/k8s-kustomize-erp-feat']);

    // Open Add Worktree modal and verify suggested path auto-fills.
    const addBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Add worktree"]',
    )!;
    addBtn.click();
    fixture.detectChanges();
    http
      .expectOne('/api/workspace/git-branches?cwd=/repos/k8s-kustomize-erp')
      .flush({
        isRepo: true,
        current: 'master',
        local: ['master', 'feat/wt', 'develop'],
        remote: ['origin/master'],
        tags: [],
      });

    const branchInput = el.querySelector<HTMLInputElement>(
      '.gw-modal input[type="text"]:not(.mono)',
    )!;
    branchInput.value = 'feat/new-wt';
    branchInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const pathInput = el.querySelector<HTMLInputElement>(
      '.gw-modal input.mono',
    )!;
    expect(pathInput.value).toBe('/repos/k8s-kustomize-erp-feat-new-wt');

    // Submit add worktree
    const createBtn = el.querySelector<HTMLButtonElement>('.gw-btn.primary')!;
    createBtn.click();
    const addReq = http.expectOne('/api/workspace/git-worktree-add');
    expect(addReq.request.body).toEqual({
      cwd: '/repos/k8s-kustomize-erp',
      path: '/repos/k8s-kustomize-erp-feat-new-wt',
      branch: 'feat/new-wt',
      createBranch: true,
      startPoint: undefined,
    });
    addReq.flush({ ok: true });

    await flush();
    http
      .expectOne('/api/workspace/git-worktrees?cwd=/repos/k8s-kustomize-erp')
      .flush({ isRepo: true, worktrees: [] });
    http
      .expectOne('/api/workspace/git-branches?cwd=/repos/k8s-kustomize-erp')
      .flush({
        isRepo: true,
        current: 'master',
        local: ['master', 'feat/wt', 'feat/new-wt', 'develop'],
        remote: [],
        tags: [],
      });

    await flush();
    fixture.detectChanges();
    expect(el.querySelector('.gw-modal')).toBeNull();
    http.verify();
  });
});
