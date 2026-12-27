import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import {
  bandCandidates,
  blockPinned,
  buildSplitDocuments,
  buildUnifiedDocument,
  changePinned,
  diffDocumentText,
  revealDiffLine,
} from '@features/workspace/components/code-viewer/code-viewer-diff';
import { enclosingDeclarations } from '@features/workspace/components/code-viewer/code-viewer-extensions';
import {
  buildDiffOverviewSegments,
  buildFileOverviewSegments,
  computeOverviewViewport,
} from '@features/workspace/components/code-viewer/code-viewer-overview';
import { grammarForPath } from '@features/workspace/components/code-viewer/code-viewer-languages';
import {
  clampLine,
  computeStickyBandPosition,
  pinAtLine,
  pinFromOffsets,
} from '@features/workspace/components/code-viewer/code-viewer-selection';
import { relativePathWithinWorkspace } from '@features/workspace/services/workspace-tabs.service';
import {
  addedFileDiff,
  computeFileDiffGutter,
  parseUnifiedDiff,
  splitRows,
  unifiedRows,
} from './diff-parser';
import {
  fileIconKind,
  formatBytes,
  languageLabelForPath,
  rankFiles,
} from '@shared/utils/file-tree';
import { changeKind, statusByPath } from '@features/git/utils/git-status';
import { highlightCode } from '@shared/utils/highlight';
import {
  formatPinBlock,
  noteFirstLineLabel,
  parseLineFragment,
  parseLineRangeFragment,
  pinRangeLabel,
} from './pin';
import { placePopover } from '@shared/utils/popover-placement';

describe('code-viewer utils', () => {
  it('highlights known languages with aliases and escapes unknown ones', () => {
    const ts = highlightCode('const a = 1;', 'ts');
    expect(ts.language).toBe('typescript');
    expect(ts.html).toContain('hljs-keyword');

    const unknown = highlightCode('<script>x</script>', 'does-not-exist');
    expect(unknown.language).toBe('text');
    expect(unknown.html).toBe('&lt;script&gt;x&lt;/script&gt;');
  });

  it('parses unified diffs into unified and split documents', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '@@ -1,3 +1,4 @@',
      ' line1',
      '-old2',
      '+new2',
      '+new3',
      ' line3',
    ].join('\n');

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(unifiedRows(parsed)).toHaveLength(6);
    expect(splitRows(parsed)).toHaveLength(5);

    const unified = buildUnifiedDocument(parsed);
    expect(unified.hunks).toHaveLength(1);
    expect(diffDocumentText(unified)).toContain('new2');
    expect(revealDiffLine(unified, 2)).toBe(2);

    const split = buildSplitDocuments(parsed);
    expect(split.left.lines.length).toBe(split.right.lines.length);

    const pin = { id: 'p1', sessionId: 's1', cwd: '/repo', path: 'a.ts', startLine: 2, endLine: 3 };
    expect(changePinned([pin], 2)).toBe(true);
    expect(blockPinned([pin], { start: 2, end: 3 })).toBe(true);
    const candidates = bandCandidates(unified, pin);
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0]!.startLine).toBeLessThanOrEqual(candidates[0]!.endLine);

    const untracked = addedFileDiff('alpha\nbeta\n');
    expect(untracked).toBe('@@ -0,0 +1,2 @@\n+alpha\n+beta');
  });

  it('maps unified diff hunks onto file-mode git gutter markers (added, modified, deleted)', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '@@ -1,4 +1,2 @@',
      '-removedTop1',
      '-removedTop2',
      ' line1',
      ' line2',
      '@@ -10,4 +8,6 @@',
      ' line8',
      '+added9',
      '+added10',
      ' line11',
      '@@ -20,4 +20,4 @@',
      ' line20',
      '-old21',
      '+mod21',
      '+mod22',
      ' line23',
      '@@ -30,5 +31,3 @@',
      ' line31',
      '-delAfter31a',
      '-delAfter31b',
      ' line32',
    ].join('\n');

    const markers = computeFileDiffGutter(parseUnifiedDiff(diff), 40);
    // Deletion before line 1 anchors above line 1
    expect(markers.get(1)).toEqual({ deletedAbove: 2 });
    // Pure additions mark added (green)
    expect(markers.get(9)).toEqual({ change: 'added' });
    expect(markers.get(10)).toEqual({ change: 'added' });
    // Replace hunk marks all replacement lines as modified (blue)
    expect(markers.get(21)).toEqual({ change: 'modified' });
    expect(markers.get(22)).toEqual({ change: 'modified' });
    // Pure deletion between lines 31 and 32 anchors below line 31
    expect(markers.get(31)).toEqual({ deletedBelow: 2 });
    // Unchanged context lines have no marker
    expect(markers.has(8)).toBe(false);
    expect(markers.has(32)).toBe(false);

    // Untracked file marks every line as added
    const untrackedMarkers = computeFileDiffGutter(
      parseUnifiedDiff(addedFileDiff('a\nb\nc\n')),
      3,
    );
    expect(untrackedMarkers.get(1)).toEqual({ change: 'added' });
    expect(untrackedMarkers.get(2)).toEqual({ change: 'added' });
    expect(untrackedMarkers.get(3)).toEqual({ change: 'added' });
    expect(untrackedMarkers.size).toBe(3);

    // Truncated file skips out-of-range markers instead of misplacing them
    const clamped = computeFileDiffGutter(parseUnifiedDiff(diff), 10);
    expect(clamped.has(21)).toBe(false);
    expect(clamped.get(10)).toEqual({ change: 'added' });
  });

  it('merges contiguous git/pin/jump lines into overview ruler segments and viewport metrics', () => {
    const gutter = new Map([
      [2, { change: 'added' as const }],
      [3, { change: 'added' as const }],
      [4, { change: 'added' as const }],
      [10, { change: 'modified' as const }],
      [11, { change: 'modified' as const }],
      [20, { deletedBelow: 3 }],
    ]);
    const pins = [
      { id: 'p1', sessionId: 's1', cwd: '/repo', path: 'a.ts', startLine: 5, endLine: 8 },
    ];
    const segs = buildFileOverviewSegments(
      gutter,
      pins,
      { startLine: 15, endLine: 16 },
      40,
      1,
    );

    expect(segs.find((s) => s.kind === 'added')).toMatchObject({
      startLine: 2,
      endLine: 4,
      lane: 'git',
      label: 'Added L2-4',
    });
    expect(segs.find((s) => s.kind === 'modified')).toMatchObject({
      startLine: 10,
      endLine: 11,
      lane: 'git',
      label: 'Changed L10-11',
    });
    expect(segs.find((s) => s.kind === 'deleted')).toMatchObject({
      startLine: 20,
      lane: 'git',
      label: '3 removed lines after L20',
    });
    expect(segs.find((s) => s.kind === 'pin')).toMatchObject({
      startLine: 5,
      endLine: 8,
      lane: 'meta',
    });
    expect(segs.find((s) => s.kind === 'jump')).toMatchObject({
      startLine: 15,
      endLine: 16,
      lane: 'meta',
    });

    // Split diff marks paired del+add as modified, pure add as added, pure del as deleted
    const parsed = parseUnifiedDiff(
      [
        '@@ -1,4 +1,4 @@',
        ' ctx',
        '-oldMod',
        '+newMod',
        '+pureAdd',
        ' ctx2',
        '-pureDel',
      ].join('\n'),
    );
    const split = buildSplitDocuments(parsed);
    const splitSegs = buildDiffOverviewSegments(split.right, split.left, [], null, 1);
    expect(splitSegs.map((s) => s.kind)).toEqual(['modified', 'added', 'deleted']);

    // Viewport thumb calculation
    const vp = computeOverviewViewport(500, 2000, 500);
    expect(vp).toEqual({ topPct: 25, heightPct: 25, scrollable: true });
    expect(computeOverviewViewport(0, 400, 400).scrollable).toBe(false);
  });

  it('converts document offsets into normalized pin ranges', () => {
    const text = 'first\nsecond\nthird';
    expect(pinFromOffsets(text, 2, 2)).toBeNull();
    expect(pinFromOffsets(text, 0, 5)).toEqual({
      startLine: 1,
      startColumn: 1,
      endColumn: 5,
      characters: 5,
      text: 'first',
    });
    // Ending at col 0 of line 2 normalizes back to end of line 1.
    expect(pinFromOffsets(text, 0, 6)).toEqual({
      startLine: 1,
      startColumn: 1,
      endColumn: 5,
      characters: 5,
      text: 'first',
    });
    // Starting at end of line 1 normalizes forward to start of line 2.
    expect(pinFromOffsets(text, 5, 12)).toEqual({
      startLine: 2,
      startColumn: 1,
      endColumn: 6,
      characters: 6,
      text: 'second',
    });
    // Selecting only the newline between lines returns null.
    expect(pinFromOffsets(text, 5, 6)).toBeNull();
    expect(pinFromOffsets(text, 0, 12, { lineOnly: true })?.endLine).toBe(2);
    expect(clampLine(99, 5)).toBe(5);
    expect(clampLine(-2, 5)).toBe(1);
    expect(
      pinAtLine(
        [{ id: '1', sessionId: 's1', cwd: '/r', path: 'a', startLine: 3, endLine: 5 }],
        4,
      )?.id,
    ).toBe('1');

    // Tall highlight sticks near bottom of viewport and clamps within [bandTop, bandBottom]
    expect(computeStickyBandPosition(0, 6000, 0, 600)).toEqual({
      top: 578,
      visible: true,
    });
    expect(computeStickyBandPosition(0, 6000, 3000, 600)).toEqual({
      top: 578,
      visible: true,
    });
    // Near bottom of highlight: stops at bandBottom - edgeInset
    expect(computeStickyBandPosition(0, 6000, 5600, 600)).toEqual({
      top: 386,
      visible: true,
    });
    // Near top of highlight peeking into bottom of viewport: stops at bandTop + edgeInset
    expect(computeStickyBandPosition(590, 2000, 0, 600)).toEqual({
      top: 604,
      visible: true,
    });
    // Offscreen highlight marks visible=false
    expect(computeStickyBandPosition(0, 200, 500, 600).visible).toBe(false);
    // Short 1-line highlight anchors directly to visBottom
    expect(computeStickyBandPosition(100, 120, 0, 600)).toEqual({
      top: 120,
      visible: true,
    });
  });

  it('maps git status, file ranking, languages, and workspace paths', () => {
    expect(changeKind('??')).toBe('U');
    expect(changeKind(' M')).toBe('M');
    expect(changeKind('UU')).toBe('C');
    expect(
      statusByPath({
        isRepo: true,
        files: [{ path: 'src/a.ts', status: ' M' }],
      }).get('src/a.ts'),
    ).toBe('M');

    expect(
      rankFiles(['docs/readme.md', 'src/app.ts', 'src/api/client.ts'], 'app')[0]
        ?.path,
    ).toBe('src/app.ts');
    expect(languageLabelForPath('Dockerfile')).toBe('dockerfile');
    expect(languageLabelForPath('src/main.ts')).toBe('typescript');
    expect(fileIconKind('packages', true, false)).toBe('folder');
    expect(fileIconKind('packages', true, true)).toBe('folder-open');
    expect(fileIconKind('src/app.ts')).toBe('ts');
    expect(fileIconKind('scripts/run.mjs')).toBe('js');
    expect(fileIconKind('package.json')).toBe('json');
    expect(fileIconKind('package-lock.json')).toBe('lock');
    expect(fileIconKind('.gitignore')).toBe('git');
    expect(fileIconKind('docs/spec.pdf')).toBe('pdf');
    expect(fileIconKind('assets/logo.png')).toBe('image');
    expect(fileIconKind('README.md')).toBe('markdown');
    expect(fileIconKind('Dockerfile')).toBe('docker');
    expect(fileIconKind('deploy.sh')).toBe('shell');
    expect(fileIconKind('schema.sql')).toBe('sql');
    expect(fileIconKind('bundle.tar.gz')).toBe('archive');
    expect(fileIconKind('unknown.bin')).toBe('file');
    expect(grammarForPath('src/main.ts')).toBeDefined();
    expect(grammarForPath('Dockerfile')).toBeDefined();
    expect(grammarForPath('binary.unknownext')).toBeUndefined();
    expect(formatBytes(2048)).toBe('2 KB');
    expect(
      relativePathWithinWorkspace('/home/me/repo/src/a.ts', '/home/me/repo'),
    ).toBe('src/a.ts');
    expect(
      relativePathWithinWorkspace('/other/repo/a.ts', '/home/me/repo'),
    ).toBeUndefined();
  });

  it('formats pins, labels, fragments, and clamps popover placement', () => {
    expect(pinRangeLabel({ startLine: 10, endLine: 15 })).toBe('L10-15');
    expect(
      pinRangeLabel({
        startLine: 10,
        endLine: 26,
        startColumn: 2,
        endColumn: 45,
      }),
    ).toBe('L10:2-L26:45');
    expect(
      pinRangeLabel({ startLine: 4, startColumn: 2, endColumn: 8 }),
    ).toBe('L4:2-8');
    expect(noteFirstLineLabel('# **Check this**')).toBe('Check this');
    expect(parseLineFragment('L12-L20')).toBe(12);
    expect(parseLineRangeFragment('1429-1436')).toEqual({
      startLine: 1429,
      endLine: 1436,
    });
    expect(parseLineRangeFragment('L42')).toEqual({ startLine: 42 });
    expect(parseLineRangeFragment('25-10')).toEqual({
      startLine: 10,
      endLine: 25,
    });
    expect(parseLineRangeFragment('L120:1-275')).toEqual({ startLine: 120 });
    expect(parseLineRangeFragment('L10:2-L26:45')).toEqual({
      startLine: 10,
      endLine: 26,
    });
    expect(parseLineRangeFragment('10:2-26:45')).toEqual({
      startLine: 10,
      endLine: 26,
    });
    expect(parseLineRangeFragment('invalid')).toBeUndefined();
    const formatted = formatPinBlock({
      id: 'p1',
      sessionId: 's1',
      cwd: '/r',
      path: 'src/a.ts',
      startLine: 2,
      text: 'const x = 1;',
      note: 'Rename me',
    });
    expect(formatted).toBe(
      '<attached_pin path="src/a.ts" range="L2">\n```ts\nconst x = 1;\n```\nNote: Rename me\n</attached_pin>',
    );

    const withCodeNote = formatPinBlock({
      id: 'p2',
      sessionId: 's1',
      cwd: '/r',
      path: 'src/a.ts',
      startLine: 10,
      endLine: 12,
      text: 'const raw = "```";',
      note: '```bash\necho hi\n```',
    });
    expect(withCodeNote).toBe(
      '<attached_pin path="src/a.ts" range="L10-12">\n````ts\nconst raw = "```";\n````\nNote:\n```bash\necho hi\n```\n</attached_pin>',
    );

    const spot = placePopover(
      { top: 700, left: 10, width: 40, height: 20 },
      { width: 300, height: 200 },
      { width: 800, height: 740 },
    );
    expect(spot.placement).toBe('above');
    expect(spot.left).toBe(8);
  });

  it('computes accurate outermost-first enclosing declarations for sticky scroll', () => {
    const doc = [
      "describe('suite', () => {", // 1
      "  it('first test', () => {", // 2
      '    const a = 1;', // 3
      '    const b = 2;', // 4
      '    expect(a + b).toBe(3);', // 5
      '  });', // 6
      '', // 7
      "  it('second test', () => {", // 8
      '    const x = 10;', // 9
      '    if (x > 0) {', // 10
      '      const y = 20;', // 11
      '      const z = 30;', // 12
      '      expect(x + y + z).toBe(60);', // 13
      '    }', // 14
      '  });', // 15
      '});', // 16
    ].join('\n');

    const state = EditorState.create({
      doc,
      extensions: [javascript({ typescript: true })],
    });

    // Inside second test's `if` block: must include suite (1), second test (8),
    // and `if` (10), and NEVER the already-closed first test (2).
    const insideIf = enclosingDeclarations(state, 12);
    expect(insideIf.map((s) => s.number)).toEqual([1, 8, 10]);

    // Inside first test: suite (1) and first test (2).
    const insideFirst = enclosingDeclarations(state, 4);
    expect(insideFirst.map((s) => s.number)).toEqual([1, 2]);
  });
});
