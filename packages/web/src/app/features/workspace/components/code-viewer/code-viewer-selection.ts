import { Text } from '@codemirror/state';
import type { CodeRangePin, PinRangeRequest } from '@features/workspace/utils/pin';

/** Clamp a 1-based line number into `[1, max(1, totalLines)]`. */
export function clampLine(line: number, totalLines: number): number {
  return Math.min(Math.max(1, Math.round(line)), Math.max(1, totalLines));
}

/** Find the narrowest pin whose line span covers `line`. */
export function pinAtLine(
  pins: readonly CodeRangePin[],
  line: number | undefined,
): CodeRangePin | undefined {
  if (line === undefined) return undefined;
  let best: CodeRangePin | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const pin of pins) {
    const end = pin.endLine ?? pin.startLine;
    if (line >= pin.startLine && line <= end) {
      const span = end - pin.startLine;
      if (span < bestSpan) {
        best = pin;
        bestSpan = span;
      }
    }
  }
  return best;
}

/**
 * Convert a CodeMirror document selection `[from, to)` into a 1-based
 * `PinRangeRequest`. Normalizes selections that start at the very end of a
 * line or end at column 0 of the next line so empty edge lines never sneak in.
 */
export function pinFromText(
  doc: Text,
  from: number,
  to: number,
  options: { lineOnly?: boolean } = {},
): PinRangeRequest | null {
  const low = Math.max(0, Math.min(Math.min(from, to), doc.length));
  const high = Math.max(0, Math.min(Math.max(from, to), doc.length));
  if (low === high) {
    return null;
  }
  let start = low;
  let end = high;
  let first = doc.lineAt(start);
  let last = doc.lineAt(end);

  if (options.lineOnly) {
    return {
      startLine: first.number,
      ...(last.number !== first.number ? { endLine: last.number } : {}),
      characters: end - start,
      text: doc.sliceString(start, end).replace(/\r?\n$/, ''),
    };
  }

  // Starting at the end of a line selects 0 characters on `first`.
  if (start === first.to && last.number > first.number) {
    first = doc.line(first.number + 1);
    start = first.from;
  }
  // Ending at column 0 of the next line selects 0 characters on `last`.
  let endColumn = end - last.from;
  if (endColumn === 0 && last.number > first.number) {
    last = doc.line(last.number - 1);
    end = last.to;
    endColumn = last.length;
  }
  if (start >= end) {
    return null;
  }
  const singleLine = last.number === first.number;
  return {
    startLine: first.number,
    ...(singleLine ? {} : { endLine: last.number }),
    startColumn: 1 + (start - first.from),
    endColumn,
    characters: end - start,
    text: doc.sliceString(start, end).replace(/\r?\n$/, ''),
  };
}

export function pinFromOffsets(
  text: string,
  from: number,
  to: number,
  options: { lineOnly?: boolean } = {},
): PinRangeRequest | null {
  return pinFromText(Text.of(text.split('\n')), from, to, options);
}

export interface StickyBandPosition {
  readonly top: number;
  readonly visible: boolean;
}

/**
 * Compute the viewport-relative Y coordinate (`translateY(-50%)` center) for a
 * pinned highlight's floating actions pill so it follows scroll smoothly while
 * staying strictly clamped within the highlight's `[bandTop, bandBottom]` bounds.
 */
export function computeStickyBandPosition(
  bandTop: number,
  bandBottom: number,
  scrollTop: number,
  viewportHeight: number,
  options: { edgeInset?: number; bottomOffset?: number } = {},
): StickyBandPosition {
  const edgeInset = options.edgeInset ?? 14;
  const bottomOffset = options.bottomOffset ?? 22;
  const visTop = bandTop - scrollTop;
  const visBottom = bandBottom - scrollTop;
  const visible = visBottom >= 0 && visTop <= viewportHeight;
  const bandHeight = bandBottom - bandTop;

  if (bandHeight < edgeInset * 2 + 4) {
    return { top: Math.round(visBottom), visible };
  }

  const minY = visTop + edgeInset;
  const maxY = visBottom - edgeInset;
  const preferredY = Math.max(edgeInset, viewportHeight - bottomOffset);
  const clamped = Math.min(maxY, Math.max(minY, preferredY));
  return { top: Math.round(clamped), visible };
}
