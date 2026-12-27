import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceApiService } from '@core/api/workspace-api.service';
import { FindInFilesModal } from './find-in-files-modal';
import type { OpenSearchMatchEvent } from '../../models/search.models';
import { splitHighlightedLines } from './search-preview.util';

describe('FindInFilesModal', () => {
  let apiMock: {
    searchText: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    try {
      globalThis.localStorage?.removeItem?.('morse.v2.findInFiles');
    } catch {
      // Ignore environments without web storage.
    }
    apiMock = {
      searchText: vi.fn().mockResolvedValue({
        cwd: '/repo',
        query: 'hello',
        results: [
          {
            path: 'src/app.ts',
            line: 2,
            column: 7,
            lineText: 'const hello = 1;',
            matches: [{ start: 6, end: 11 }],
          },
        ],
        totalMatches: 1,
        matchedFiles: 1,
        scannedFiles: 3,
        truncated: false,
      }),
      readFile: vi.fn().mockResolvedValue({
        path: 'src/app.ts',
        content: 'const a = 0;\nconst hello = 1;\n',
        size: 30,
        binary: false,
        truncated: false,
      }),
    };

    await TestBed.configureTestingModule({
      imports: [FindInFilesModal],
      providers: [{ provide: WorkspaceApiService, useValue: apiMock }],
    }).compileComponents();
  });

  it('stays compact without selection when idle and expands once matches load', async () => {
    vi.useFakeTimers();
    try {
      const fixture = TestBed.createComponent(FindInFilesModal);
      fixture.componentRef.setInput('cwd', '/repo');
      fixture.detectChanges();

      const card = fixture.nativeElement.querySelector('.fif-card') as HTMLElement;
      expect(card.classList.contains('has-selection')).toBe(false);
      expect(fixture.nativeElement.querySelector('.fif-open-btn')).toBeNull();

      const input = fixture.nativeElement.querySelector('.fif-input') as HTMLInputElement;
      input.value = 'hello';
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();

      await vi.advanceTimersByTimeAsync(160);
      await fixture.whenStable();
      fixture.detectChanges();

      expect(card.classList.contains('has-selection')).toBe(true);
      const openBtn = fixture.nativeElement.querySelector('.fif-open-btn') as HTMLButtonElement | null;
      expect(openBtn).not.toBeNull();

      const opened: OpenSearchMatchEvent[] = [];
      fixture.componentInstance.openMatch.subscribe((e) => opened.push(e));
      openBtn!.click();
      expect(opened).toEqual([
        { path: 'src/app.ts', line: 2, column: 7, keepOpen: false },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles file mask via compact mask button and closes on Escape', async () => {
    const fixture = TestBed.createComponent(FindInFilesModal);
    fixture.componentRef.setInput('cwd', '/repo');
    const dismissed = vi.fn();
    fixture.componentInstance.dismiss.subscribe(dismissed);
    fixture.detectChanges();

    const maskBtn = fixture.nativeElement.querySelector('.fif-mask-toggle-btn') as HTMLButtonElement;
    expect(maskBtn.getAttribute('aria-pressed')).toBe('false');
    maskBtn.click();
    fixture.detectChanges();
    expect(maskBtn.getAttribute('aria-pressed')).toBe('true');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(dismissed).toHaveBeenCalledTimes(1);
  });

  it('splits multi-line highlight spans cleanly across newlines', () => {
    expect(splitHighlightedLines('<span class="kw">a\nb</span>\nc')).toEqual([
      '<span class="kw">a</span>',
      '<span class="kw">b</span>',
      'c',
    ]);
  });
});
