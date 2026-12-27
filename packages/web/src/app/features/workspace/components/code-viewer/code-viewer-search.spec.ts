import { TestBed } from '@angular/core/testing';
import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { CodeViewer } from './code-viewer';
import { buildFileOverviewSegments } from './code-viewer-overview';
import {
  findDocumentMatches,
  mergeSplitMatches,
  pickNearestMatchIndex,
} from './code-viewer-search';

describe('code-viewer search utilities', () => {
  const sampleDoc = Text.of([
    'const Foo = "foo";',
    'const foobar = foo + FOO;',
    'const bar = 123;',
  ]);

  it('finds literal matches with case-sensitivity and whole-word options', () => {
    const basic = findDocumentMatches(sampleDoc, 'main', {
      query: 'foo',
      caseSensitive: false,
      wholeWord: false,
      regex: false,
    });
    expect(basic.error).toBeNull();
    expect(basic.matches.map((m) => m.line)).toEqual([1, 1, 2, 2, 2]);

    const sensitive = findDocumentMatches(sampleDoc, 'main', {
      query: 'foo',
      caseSensitive: true,
      wholeWord: false,
      regex: false,
    });
    expect(sensitive.matches).toHaveLength(3);

    const whole = findDocumentMatches(sampleDoc, 'main', {
      query: 'foo',
      caseSensitive: false,
      wholeWord: true,
      regex: false,
    });
    expect(whole.matches).toHaveLength(4); // excludes "foobar"
  });

  it('supports regex queries, protects against zero-length loops, and reports invalid regex', () => {
    const regexRes = findDocumentMatches(sampleDoc, 'main', {
      query: 'foo\\w*',
      caseSensitive: false,
      wholeWord: false,
      regex: true,
    });
    expect(regexRes.error).toBeNull();
    expect(regexRes.matches).toHaveLength(5);

    const zeroLen = findDocumentMatches(sampleDoc, 'main', {
      query: 'a*',
      caseSensitive: false,
      wholeWord: false,
      regex: true,
    });
    expect(zeroLen.error).toBeNull();

    const invalid = findDocumentMatches(sampleDoc, 'main', {
      query: '[unclosed',
      caseSensitive: false,
      wholeWord: false,
      regex: true,
    });
    expect(invalid.matches).toEqual([]);
    expect(invalid.error).toBeTruthy();
  });

  it('merges split-diff matches in reading order and picks nearest match index', () => {
    const merged = mergeSplitMatches(
      [
        { pane: 'left', from: 0, to: 3, line: 2 },
        { pane: 'left', from: 20, to: 23, line: 5 },
      ],
      [
        { pane: 'main', from: 0, to: 3, line: 1 },
        { pane: 'main', from: 10, to: 13, line: 2 },
      ],
    );
    expect(merged.map((m) => `${m.pane}:${m.line}`)).toEqual([
      'main:1',
      'left:2',
      'main:2',
      'left:5',
    ]);
    expect(pickNearestMatchIndex(merged, 'main', 5, 2)).toBe(2);
    expect(pickNearestMatchIndex(merged, 'main', 999, 99)).toBe(0);
  });

  it('emits search match ticks on the overview ruler', () => {
    const segs = buildFileOverviewSegments(
      new Map(),
      [],
      null,
      20,
      1,
      [2, 2, 10, 15],
      10,
    );
    expect(segs.filter((s) => s.kind === 'search').map((s) => s.startLine)).toEqual([
      2, 15,
    ]);
    expect(
      segs.filter((s) => s.kind === 'search-current').map((s) => s.startLine),
    ).toEqual([10]);
  });
});

describe('CodeViewer floating Find widget', () => {
  it('searches, toggles options, navigates matches, and closes on Escape without any replace controls', async () => {
    const openStates: boolean[] = [];
    const fixture = TestBed.createComponent(CodeViewer);
    fixture.componentRef.setInput(
      'text',
      'const alpha = 1;\nconst ALPHA = 2;\nconst alphabet = 3;\n',
    );
    fixture.componentRef.setInput('path', 'src/sample.ts');
    fixture.componentInstance.findOpenChange.subscribe((v) => openStates.push(v));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.cv-find')).toBeNull();

    fixture.componentInstance.openFind();
    fixture.detectChanges();
    expect(openStates).toEqual([true]);

    const findBar = el.querySelector('.cv-find') as HTMLElement;
    expect(findBar).not.toBeNull();
    expect(findBar.querySelectorAll('input').length).toBe(1); // no Replace input

    const input = findBar.querySelector('.cv-find-input') as HTMLInputElement;
    input.value = 'alpha';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      '1 of 3',
    );

    // Next match via Enter
    findBar.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    fixture.detectChanges();
    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      '2 of 3',
    );

    // Previous match via Shift+Enter
    findBar.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        shiftKey: true,
        bubbles: true,
      }),
    );
    fixture.detectChanges();
    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      '1 of 3',
    );

    // Toggle Match Case -> only "alpha" and "alphabet" match
    (
      findBar.querySelector(
        'button[aria-label="Match Case"]',
      ) as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      '1 of 2',
    );

    // Toggle Match Whole Word -> only "alpha" matches
    (
      findBar.querySelector(
        'button[aria-label="Match Whole Word"]',
      ) as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      '1 of 1',
    );

    // Non-matching query displays "No results"
    input.value = 'zzzzzz';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(findBar.querySelector('.cv-find-count')?.textContent?.trim()).toBe(
      'No results',
    );
    expect(
      findBar.querySelector('.cv-find-count')?.classList.contains('empty'),
    ).toBe(true);

    // Escape closes the Find bar
    findBar.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    fixture.detectChanges();
    expect(el.querySelector('.cv-find')).toBeNull();
    expect(openStates).toEqual([true, false]);
  });
});
