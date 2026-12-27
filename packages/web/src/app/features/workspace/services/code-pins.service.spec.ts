import { TestBed } from '@angular/core/testing';
import { CodePinsService } from './code-pins.service';

describe('CodePinsService', () => {
  let service: CodePinsService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(CodePinsService);
  });

  it('scopes pins by session, deduplicates path pins, and supports note updates', () => {
    const p1 = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    const p1Dup = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    expect(p1Dup.id).toBe(p1.id);

    service.addPin('s2', '/repo', 'src/b.ts', {
      startLine: 10,
      endLine: 12,
      text: 'const x = 1;',
    });
    expect(service.pinsForSession('s1')).toHaveLength(1);
    expect(service.pinsForSession('s2')).toHaveLength(1);

    service.updateNote(p1.id, 'Important file');
    expect(service.pinsForSession('s1')[0]?.note).toBe('Important file');

    service.updateNote(p1.id, '   ');
    expect(service.pinsForSession('s1')[0]?.note).toBeUndefined();
  });

  it('deduplicates path pins and isolates them from line-range pinsForFile', () => {
    const first = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    const dup = service.addPathPin('s1', '/repo', 'src/a.ts', 'file');
    const dir = service.addPathPin('s1', '/repo', 'src', 'dir');
    const range = service.addPin('s1', '/repo', 'src/a.ts', {
      startLine: 10,
      endLine: 15,
      text: 'const x = 1;',
    });

    expect(dup.id).toBe(first.id);
    expect(service.pinsForSession('s1').map((p) => p.id)).toEqual([
      first.id,
      dir.id,
      range.id,
    ]);
    // CodeViewer's pinsForFile must only return line-range pins.
    expect(service.pinsForFile('s1', '/repo', 'src/a.ts')).toEqual([range]);

    service.updateNote(dir.id, 'Focus on this folder');
    expect(service.formatForPrompt('s1')).toContain(
      '<attached_pin path="src" kind="dir">\nNote: Focus on this folder\n</attached_pin>',
    );
  });

  it('rekeys draft session pins, formats prompt blocks, and clears a session', () => {
    service.addPin('draft-1', '/repo', 'src/app.ts', {
      startLine: 1,
      endLine: 2,
      text: 'export {};',
    });

    service.rekeySession('draft-1', 'real-1');
    expect(service.pinsForSession('draft-1')).toHaveLength(0);
    expect(service.pinsForSession('real-1')).toHaveLength(1);

    const formatted = service.formatForPrompt('real-1');
    expect(formatted).toContain('attached_pin');
    expect(formatted).toContain('src/app.ts');

    service.clearSession('real-1');
    expect(service.pinsForSession('real-1')).toHaveLength(0);
  });

  it('keeps adjacent ranges separate and merges overlapping pins with re-sliced text', () => {
    const fileContent = [
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
    ].join('\n');

    const p1 = service.addPin('s1', '/repo', 'src/a.ts', {
      startLine: 1,
      endLine: 3,
      text: 'line 1\nline 2\nline 3',
    });
    service.updateNote(p1.id, 'First note');

    // Adjacent (starts on line 4) stays separate.
    const p2 = service.addPin('s1', '/repo', 'src/a.ts', {
      startLine: 4,
      endLine: 5,
      text: 'line 4\nline 5',
    });
    expect(service.pinsForSession('s1')).toHaveLength(2);

    // Overlapping span across both pins merges into a single pin.
    const merged = service.addPin(
      's1',
      '/repo',
      'src/a.ts',
      {
        startLine: 2,
        endLine: 6,
        text: 'line 2\nline 3\nline 4\nline 5\nline 6',
      },
      { sourceText: fileContent },
    );

    const list = service.pinsForSession('s1');
    expect(list).toHaveLength(1);
    expect(merged.id).toBe(p1.id);
    expect(merged.id).not.toBe(p2.id);
    expect(merged.startLine).toBe(1);
    expect(merged.endLine).toBe(6);
    expect(merged.note).toBe('First note');
    expect(merged.text).toBe(fileContent);
  });

  it('joins notes when merging multiple annotated pins and preserves covered pins', () => {
    const content = 'alpha beta gamma\ndelta epsilon\nzeta eta';

    const p1 = service.addPin('s1', '/repo', 'src/b.ts', {
      startLine: 1,
      endLine: 1,
      startColumn: 1,
      endColumn: 5,
      text: 'alpha',
    });
    const p2 = service.addPin('s1', '/repo', 'src/b.ts', {
      startLine: 2,
      endLine: 2,
      startColumn: 1,
      endColumn: 5,
      text: 'delta',
    });
    service.updateNote(p1.id, 'Note A');
    service.updateNote(p2.id, 'Note B');

    // Same-line partial selection merges with p1.
    const sameLine = service.addPin(
      's1',
      '/repo',
      'src/b.ts',
      {
        startLine: 1,
        startColumn: 12,
        endColumn: 16,
        text: 'gamma',
      },
      { sourceText: content },
    );
    expect(service.pinsForSession('s1')).toHaveLength(2);
    expect(sameLine.startLine).toBe(1);
    expect(sameLine.startColumn).toBe(1);
    expect(sameLine.endColumn).toBe(16);
    expect(sameLine.text).toBe('alpha beta gamma');

    // Fully covered subset returns existing pin without modifying it.
    const dup = service.addPin('s1', '/repo', 'src/b.ts', {
      startLine: 1,
      startColumn: 7,
      endColumn: 10,
      text: 'beta',
    });
    expect(dup.id).toBe(p1.id);
    expect(service.pinsForSession('s1')).toHaveLength(2);

    // Bridge p1 and p2 -> joins notes with separator.
    const bridged = service.addPin(
      's1',
      '/repo',
      'src/b.ts',
      {
        startLine: 1,
        endLine: 2,
        startColumn: 10,
        endColumn: 10,
        text: 'ignored',
      },
      { sourceText: content },
    );
    expect(service.pinsForSession('s1')).toHaveLength(1);
    expect(bridged.note).toBe('Note A\n\n---\n\nNote B');
    expect(bridged.startLine).toBe(1);
    expect(bridged.endLine).toBe(2);
    expect(bridged.startColumn).toBe(1);
    expect(bridged.endColumn).toBe(10);
    expect(bridged.text).toBe('alpha beta gamma\ndelta epsi');
  });

  it('handles mixed line-only and column pins when merging', () => {
    const content = 'first line\nsecond line\nthird line\nfourth line';

    // Line-only start + column end -> keeps col 1 start and column end.
    service.addPin('s1', '/repo', 'src/c.ts', {
      startLine: 1,
      endLine: 2,
      text: 'first line\nsecond line',
    });
    const m1 = service.addPin(
      's1',
      '/repo',
      'src/c.ts',
      {
        startLine: 2,
        endLine: 3,
        startColumn: 1,
        endColumn: 5,
        text: 'second line\nthird',
      },
      { sourceText: content },
    );
    expect(service.pinsForSession('s1')).toHaveLength(1);
    expect(m1.startLine).toBe(1);
    expect(m1.endLine).toBe(3);
    expect(m1.startColumn).toBe(1);
    expect(m1.endColumn).toBe(5);
    expect(m1.text).toBe('first line\nsecond line\nthird');

    // Column start + line-only end without sourceText -> drops columns cleanly.
    const m2 = service.addPin('s1', '/repo', 'src/c.ts', {
      startLine: 3,
      endLine: 4,
      text: 'third line\nfourth line',
    });
    expect(service.pinsForSession('s1')).toHaveLength(1);
    expect(m2.startLine).toBe(1);
    expect(m2.endLine).toBe(4);
    expect(m2.startColumn).toBeUndefined();
    expect(m2.endColumn).toBeUndefined();

    // File-mode selection overlapping a diff-mode pin re-slices from file text.
    service.addPin('s1', '/repo', 'src/d.ts', {
      startLine: 2,
      endLine: 2,
      text: '− old line\n+ second line',
    });
    const m3 = service.addPin(
      's1',
      '/repo',
      'src/d.ts',
      {
        startLine: 1,
        endLine: 3,
        text: 'first line\nsecond line\nthird line',
      },
      { sourceText: content },
    );
    expect(service.pinsForFile('s1', '/repo', 'src/d.ts')).toHaveLength(1);
    expect(m3.text).toBe('first line\nsecond line\nthird line');
  });

  it('merges overlapping selection text line-by-line when sourceText is unavailable', () => {
    service.addPin('s1', '/repo', 'src/ext.ts', {
      startLine: 9,
      endLine: 11,
      startColumn: 1,
      endColumn: 10,
      text: 'line 9\nline 10\nline 11',
    });

    const merged = service.addPin('s1', '/repo', 'src/ext.ts', {
      startLine: 8,
      endLine: 12,
      startColumn: 1,
      endColumn: 15,
      text: 'line 8\nline 9\nline 10\nline 11\nline 12',
    });
    expect(merged.text).toBe('line 8\nline 9\nline 10\nline 11\nline 12');

    // Partial overlap extending beyond end combines unique lines without duplicating.
    const extended = service.addPin('s1', '/repo', 'src/ext.ts', {
      startLine: 11,
      endLine: 13,
      startColumn: 1,
      endColumn: 12,
      text: 'line 11\nline 12\nline 13',
    });
    expect(service.pinsForFile('s1', '/repo', 'src/ext.ts')).toHaveLength(1);
    expect(extended.startLine).toBe(8);
    expect(extended.endLine).toBe(13);
    expect(extended.text).toBe(
      'line 8\nline 9\nline 10\nline 11\nline 12\nline 13',
    );
  });
});
