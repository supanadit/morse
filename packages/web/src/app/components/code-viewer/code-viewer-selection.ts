import { Text } from '@codemirror/state';
import type { CodePin, PinRangeRequest } from '../../utils/pin';

/** Clamp a 1-based line number into `[1, max(1, totalLines)]`. */
export function clampLine(line: number, totalLines: number): number {
  return Math.min(Math.max(1, Math.round(line)), Math.max(1, totalLines));
}

/** Find the first pin whose line span covers `line`. */
export function pinAtLine(
  pins: readonly CodePin[],
  line: number | undefined,
): CodePin | undefined {
  if (line === undefined) return undefined;
  return pins.find(
    (pin) => line >= pin.startLine && line <= (pin.endLine ?? pin.startLine),
  );
}

/**
 * Convert a CodeMirror document selection `[from, to)` into a 1-based
 * `PinRangeRequest`. Normalizes selections that end at column 0 of the next
 * line back to the previous line's end.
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
  const first = doc.lineAt(low);
  let last = doc.lineAt(high);

  if (options.lineOnly) {
    return {
      startLine: first.number,
      ...(last.number !== first.number ? { endLine: last.number } : {}),
      characters: high - low,
      text: doc.sliceString(low, high).replace(/\r?\n$/, ''),
    };
  }

  let endColumn = high - last.from;
  if (endColumn === 0 && last.number > first.number) {
    last = doc.line(last.number - 1);
    endColumn = last.length;
  }
  const singleLine = last.number === first.number;
  return {
    startLine: first.number,
    ...(singleLine ? {} : { endLine: last.number }),
    startColumn: 1 + (low - first.from),
    endColumn,
    characters: high - low,
    text: doc.sliceString(low, high).replace(/\r?\n$/, ''),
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
