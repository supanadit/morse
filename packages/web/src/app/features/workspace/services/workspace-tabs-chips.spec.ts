import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { CodePinsService } from './code-pins.service';
import { WorkspaceTabsService } from './workspace-tabs.service';
import { duplicateBasenames } from '@shared/domain/workspace-paths';

describe('per-session file chips and pins', () => {
  it('scopes file chips to their owning session and disambiguates duplicate basenames', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const tabs = TestBed.inject(WorkspaceTabsService);

    const a1 = tabs.openFile('/repo', 'src/a/index.ts', { sessionId: 's1' });
    const a2 = tabs.openFile('/repo', 'src/b/index.ts', { sessionId: 's1' });
    const b1 = tabs.openFile('/repo', 'src/a/index.ts', { sessionId: 's2' });

    expect(a1.mention).toBe(true);
    expect(a1.id).toBe('mention:s1:src/a/index.ts');
    expect(b1.id).toBe('mention:s2:src/a/index.ts');

    const s1Chips = tabs.chipsForSession('s1');
    expect(s1Chips).toHaveLength(2);
    expect(duplicateBasenames(s1Chips).has('index.ts')).toBe(true);
    expect(tabs.chipsForSession('s2').map((c) => c.id)).toEqual([b1.id]);
    expect(tabs.chipOwner(a2.id)).toBe('s1');

    tabs.rekeySession('s1', 's1-real');
    expect(tabs.chipsForSession('s1')).toHaveLength(0);
    expect(tabs.chipsForSession('s1-real')).toHaveLength(2);

    tabs.closeSessionChips('s1-real');
    expect(tabs.chipsForSession('s1-real')).toHaveLength(0);
    expect(tabs.chipsForSession('s2')).toHaveLength(1);
  });

  it('isolates pinned code ranges per session and supports rekeying', () => {
    TestBed.configureTestingModule({});
    const pins = TestBed.inject(CodePinsService);

    pins.addPin('draft:1', '/repo', 'src/a.ts', { startLine: 1, text: 'a' });
    pins.addPin('s2', '/repo', 'src/b.ts', { startLine: 5, text: 'b' });

    expect(pins.pinsForSession('draft:1')).toHaveLength(1);
    expect(pins.pinsForSession('s2')).toHaveLength(1);
    expect(pins.formatForPrompt('draft:1')).toContain('src/a.ts');
    expect(pins.formatForPrompt('draft:1')).not.toContain('src/b.ts');

    pins.rekeySession('draft:1', 's1');
    expect(pins.pinsForSession('draft:1')).toHaveLength(0);
    expect(pins.pinsForSession('s1')).toHaveLength(1);

    pins.clearSession('s1');
    expect(pins.pinsForSession('s1')).toHaveLength(0);
    expect(pins.pinsForSession('s2')).toHaveLength(1);
  });

  it('preserves per-file scrollTop and yields to newer explicit line jumps', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const tabs = TestBed.inject(WorkspaceTabsService);

    const tab = tabs.openFile('/repo', 'src/app.ts', {
      sessionId: 's1',
      line: 20,
    });
    expect(tabs.getRestorableScrollTop(tab.id)).toBeUndefined();

    tabs.setScrollTop(tab.id, 640);
    expect(tabs.getRestorableScrollTop(tab.id)).toBe(640);

    // Explicit jump invalidates the stale scroll position until the user scrolls again.
    tabs.jumpToLine(tab.id, 80);
    expect(tabs.getRestorableScrollTop(tab.id)).toBeUndefined();

    tabs.setScrollTop(tab.id, 1280);
    expect(tabs.getRestorableScrollTop(tab.id)).toBe(1280);
  });

  it('closes other chips and chips to the right strictly inside the owning session row', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const tabs = TestBed.inject(WorkspaceTabsService);

    const a = tabs.openFile('/repo', 'src/a.ts', { sessionId: 's1' });
    const b = tabs.openFile('/repo', 'src/b.ts', { sessionId: 's1' });
    const c = tabs.openFile('/repo', 'src/c.ts', { sessionId: 's1' });
    const otherSession = tabs.openFile('/repo', 'src/d.ts', { sessionId: 's2' });
    const standalone = tabs.openFile('/repo', 'src/e.ts');

    tabs.setScrollTop(c.id, 300);
    const rightResult = tabs.closeChipsToRight(a.id);
    expect(rightResult).toEqual({ owner: 's1', closedIds: [b.id, c.id] });
    expect(tabs.chipsForSession('s1').map((t) => t.id)).toEqual([a.id]);
    expect(tabs.getRestorableScrollTop(c.id)).toBeUndefined();
    expect(tabs.getTab(otherSession.id)).toBeDefined();
    expect(tabs.getTab(standalone.id)).toBeDefined();

    const b2 = tabs.openFile('/repo', 'src/b.ts', { sessionId: 's1' });
    const c2 = tabs.openFile('/repo', 'src/c.ts', { sessionId: 's1' });
    expect(tabs.closeOtherChips(b2.id)).toBe('s1');
    expect(tabs.chipsForSession('s1').map((t) => t.id)).toEqual([b2.id]);
    expect(tabs.getTab(c2.id)).toBeUndefined();
    expect(tabs.getTab(otherSession.id)).toBeDefined();
    expect(tabs.getTab(standalone.id)).toBeDefined();

    // Calling chip-scoped operations on a standalone file is a no-op.
    expect(tabs.closeOtherChips(standalone.id)).toBeUndefined();
    expect(tabs.closeChipsToRight(standalone.id)).toBeUndefined();
    expect(tabs.getTab(standalone.id)).toBeDefined();
  });

  it('extracts readable API error messages instead of [object Object] when reading files or diffs fails', async () => {
    const apiMock = {
      readFile: vi.fn().mockRejectedValue({
        status: 404,
        error: { message: 'No such file: internal/repository/cmake.go' },
      }),
      gitDiff: vi.fn().mockRejectedValue({}),
      gitStatus: vi.fn().mockResolvedValue({ isRepo: true, files: [] }),
    };
    TestBed.configureTestingModule({
      providers: [{ provide: WorkspaceApiService, useValue: apiMock }],
    });
    const tabs = TestBed.inject(WorkspaceTabsService);

    const tab = tabs.openFile('/repo', 'internal/repository/cmake.go', {
      mode: 'unified',
    });
    await Promise.resolve();
    await Promise.resolve();

    const updated = tabs.getTab(tab.id)!;
    expect(updated.error).toBe('No such file: internal/repository/cmake.go');
    expect(updated.diffError).toBe('Failed to load diff');
  });
});
