import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import type { DiffDocument } from './code-viewer-diff';
import {
  buildFilePinDecorationRanges,
  resolvePinBandTarget,
} from './code-viewer-pins';

const doc = Text.of(['line one', 'line two', 'line three']);

describe('code-viewer pins helpers', () => {
  it('builds line decorations for whole-line pins and mark ranges for column pins', () => {
    const ranges = buildFilePinDecorationRanges(
      [
        {
          id: 'p1',
          sessionId: 's1',
          cwd: '/repo',
          path: 'a.ts',
          kind: 'code',
          startLine: 2,
          endLine: 3,
          text: 'line two\nline three',
        },
        {
          id: 'p2',
          sessionId: 's1',
          cwd: '/repo',
          path: 'a.ts',
          kind: 'code',
          startLine: 1,
          endLine: 1,
          startColumn: 1,
          endColumn: 5,
          text: 'line',
        },
      ],
      doc,
    );

    expect(ranges).toHaveLength(3);
    expect(ranges[0]!.from).toBe(doc.line(2).from);
    expect(ranges[1]!.from).toBe(doc.line(3).from);
    expect(ranges[2]!.from).toBe(0);
    expect(ranges[2]!.to).toBe(5);
  });

  it('clamps out-of-range pins into the document bounds', () => {
    const ranges = buildFilePinDecorationRanges(
      [
        {
          id: 'p1',
          sessionId: 's1',
          cwd: '/repo',
          path: 'a.ts',
          kind: 'code',
          startLine: 99,
          endLine: 120,
          text: 'line three',
        },
      ],
      doc,
    );

    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.from).toBe(doc.line(3).from);
  });

  it('prefers diff change-block candidates over plain hunk spans', () => {
    const diffDoc: DiffDocument = {
      lines: [
        { kind: 'context', text: 'a', newLine: 1, newAnchor: 1 },
        { kind: 'add', text: 'b', newLine: 2, newAnchor: 2 },
        { kind: 'add', text: 'c', newLine: 3, newAnchor: 3 },
        { kind: 'context', text: 'd', newLine: 4, newAnchor: 4 },
      ],
      hunks: [],
    };
    const target = resolvePinBandTarget(
      { startLine: 1, endLine: 4 },
      [{ diffDoc }],
    );

    expect(target).toEqual({
      surfaceIndex: 0,
      startLine: 2,
      endLine: 3,
    });
  });

  it('falls back to the pin line range on non-diff surfaces', () => {
    const target = resolvePinBandTarget(
      { startLine: 3, endLine: 5 },
      [{}, {}],
    );
    expect(target).toEqual({
      surfaceIndex: 0,
      startLine: 3,
      endLine: 5,
    });
  });
});
