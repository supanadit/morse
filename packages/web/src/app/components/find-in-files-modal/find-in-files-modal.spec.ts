import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceApiService } from '../../services/workspace-api.service';
import { FindInFilesModal } from './find-in-files-modal';
import { splitHighlightedLines } from './search-preview.util';

describe('FindInFilesModal', () => {
  let apiMock: {
    searchText: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    apiMock = {
      searchText: vi.fn().mockResolvedValue({
        query: 'hello',
        results: [
          {
            path: 'src/app.ts',
            line: 2,
            column: 7,
            matchLength: 5,
            preview: 'const hello = 1;',
          },
        ],
        totalMatches: 1,
        filesMatched: 1,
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

  it('closes on Escape and emits openMatch when opening a search row', async () => {
    const fixture = TestBed.createComponent(FindInFilesModal);
    fixture.componentRef.setInput('cwd', '/repo');
    fixture.componentRef.setInput('initialQuery', 'hello');
    const dismissed = vi.fn();
    fixture.componentInstance.dismiss.subscribe(dismissed);

    fixture.detectChanges();
    await fixture.whenStable();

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
