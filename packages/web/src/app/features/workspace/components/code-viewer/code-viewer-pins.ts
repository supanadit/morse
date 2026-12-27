import type { Range, Text } from '@codemirror/state';
import type { Decoration } from '@codemirror/view';
import type { CodeRangePin } from '@shared/domain/pin';
import { bandCandidates, type DiffDocument } from './code-viewer-diff';
import { pinLineDeco, pinMarkDeco } from './code-viewer-extensions';

export function buildFilePinDecorationRanges(
  pins: readonly CodeRangePin[],
  doc: Text,
): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  for (const pin of pins) {
    const first = Math.min(Math.max(1, pin.startLine), doc.lines);
    const last = Math.min(Math.max(first, pin.endLine ?? first), doc.lines);
    if (pin.startColumn !== undefined && pin.endColumn !== undefined) {
      const firstLine = doc.line(first);
      const lastLine = doc.line(last);
      const fromOffset =
        firstLine.from +
        Math.max(0, Math.min(pin.startColumn - 1, firstLine.length));
      const toOffset =
        lastLine.from + Math.max(0, Math.min(pin.endColumn, lastLine.length));
      if (fromOffset < toOffset) {
        ranges.push(pinMarkDeco.range(fromOffset, toOffset));
        continue;
      }
    }
    for (let lineNum = first; lineNum <= last; lineNum += 1) {
      ranges.push(pinLineDeco.range(doc.line(lineNum).from));
    }
  }
  return ranges;
}

export interface PinBandSurface {
  readonly diffDoc?: DiffDocument;
}

export interface PinBandTarget {
  readonly surfaceIndex: number;
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Picks the highest-priority surface/line range to anchor a pin's sticky band,
 * preferring diff change blocks over full hunk spans when available.
 */
export function resolvePinBandTarget(
  pin: Pick<CodeRangePin, 'startLine' | 'endLine'>,
  surfaces: readonly PinBandSurface[],
): PinBandTarget | undefined {
  let best:
    | {
        surfaceIndex: number;
        startLine: number;
        endLine: number;
        rank: number;
      }
    | undefined;
  for (let index = 0; index < surfaces.length; index += 1) {
    const surface = surfaces[index]!;
    const candidates = surface.diffDoc
      ? bandCandidates(surface.diffDoc, pin)
      : [
          {
            startLine: pin.startLine,
            endLine: pin.endLine ?? pin.startLine,
            rank: 0,
          },
        ];
    for (const candidate of candidates) {
      if (!best || candidate.rank < best.rank) {
        best = { surfaceIndex: index, ...candidate };
      }
    }
  }
  if (!best) return undefined;
  return {
    surfaceIndex: best.surfaceIndex,
    startLine: best.startLine,
    endLine: best.endLine,
  };
}
