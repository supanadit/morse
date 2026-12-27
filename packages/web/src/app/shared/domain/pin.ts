import { fileExtension } from '@shared/utils/file-tree';

/**
 * Unified model for code ranges highlighted/pinned from the code viewer or diff
 * view, along with optional Markdown annotation notes.
 */

export type PinTargetKind = 'code' | 'file' | 'dir';

export interface CodePin {
  readonly id: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** Project-relative POSIX file or directory path. */
  readonly path: string;
  /** Target kind; omitted or `'code'` means a pinned line/column range. */
  readonly kind?: PinTargetKind;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly text?: string;
  readonly note?: string;
}

export interface CodeRangePin extends CodePin {
  readonly startLine: number;
}

export function isCodeRangePin(pin: CodePin): pin is CodeRangePin {
  return (
    (pin.kind === undefined || pin.kind === 'code') &&
    typeof pin.startLine === 'number'
  );
}

export function isPathPin(pin: Pick<CodePin, 'kind' | 'startLine'>): boolean {
  return pin.kind === 'file' || pin.kind === 'dir' || pin.startLine === undefined;
}

export interface PinRangeRequest {
  readonly startLine: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly characters?: number;
  readonly text?: string;
}

export type PinCollisionKind = 'none' | 'covered' | 'merge';

export interface PinMergePlan {
  readonly kind: PinCollisionKind;
  /** Colliding existing pins sorted in line order. */
  readonly colliding: readonly CodeRangePin[];
  /** Union range covering `request` and all `colliding` pins. */
  readonly merged: PinRangeRequest;
  /** Merged note text when combining colliding notes (if any). */
  readonly note?: string;
  /** Preferred pin id to preserve (first colliding pin with a note, else first colliding pin). */
  readonly primaryId?: string;
}

type RangeLike = Pick<
  CodePin,
  'startLine' | 'endLine' | 'startColumn' | 'endColumn'
> & { readonly startLine: number };

function isLineOnlyRange(range: RangeLike): boolean {
  return range.startColumn === undefined || range.endColumn === undefined;
}

/** True when two line ranges share at least one line (adjacent ranges do not collide). */
export function rangesOverlapLines(a: RangeLike, b: RangeLike): boolean {
  const aEnd = a.endLine ?? a.startLine;
  const bEnd = b.endLine ?? b.startLine;
  return a.startLine <= bEnd && b.startLine <= aEnd;
}

/** True when `outer` completely contains `inner` (line and column bounds). */
export function rangeCovers(outer: RangeLike, inner: RangeLike): boolean {
  const outerEnd = outer.endLine ?? outer.startLine;
  const innerEnd = inner.endLine ?? inner.startLine;
  if (outer.startLine > inner.startLine || outerEnd < innerEnd) {
    return false;
  }

  const outerLineOnly = isLineOnlyRange(outer);
  const innerLineOnly = isLineOnlyRange(inner);

  if (outer.startLine === inner.startLine && !outerLineOnly) {
    const innerStartCol = innerLineOnly ? 1 : inner.startColumn!;
    if (outer.startColumn! > innerStartCol) {
      return false;
    }
  }

  if (outerEnd === innerEnd && !outerLineOnly) {
    if (innerLineOnly) {
      return false;
    }
    if (outer.endColumn! < inner.endColumn!) {
      return false;
    }
  }

  return true;
}

/** Extract the exact substring of `content` covered by `range` (1-based lines/columns). */
export function slicePinText(
  content: string,
  range: RangeLike,
): string | undefined {
  if (content.length === 0) return undefined;
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 0) return undefined;

  const startLine = Math.min(Math.max(1, range.startLine), lines.length);
  const endLine = Math.min(
    Math.max(startLine, range.endLine ?? startLine),
    lines.length,
  );

  if (isLineOnlyRange(range)) {
    return lines
      .slice(startLine - 1, endLine)
      .join('\n')
      .replace(/\r?\n$/, '');
  }

  const firstText = lines[startLine - 1] ?? '';
  const lastText = lines[endLine - 1] ?? '';
  const startIdx = Math.max(0, Math.min(range.startColumn! - 1, firstText.length));
  const endIdx = Math.max(0, Math.min(range.endColumn!, lastText.length));

  if (startLine === endLine) {
    return firstText.slice(startIdx, Math.max(startIdx, endIdx));
  }

  return [
    firstText.slice(startIdx),
    ...lines.slice(startLine, endLine - 1),
    lastText.slice(0, endIdx),
  ]
    .join('\n')
    .replace(/\r?\n$/, '');
}

function lineLengthAt(content: string, lineNumber: number): number | undefined {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const line = lines[lineNumber - 1];
  return line !== undefined ? line.length : undefined;
}

function mergePinNotes(pins: readonly CodeRangePin[]): string | undefined {
  const notes = pins
    .map((pin) => pin.note)
    .filter((note): note is string => note !== undefined && note.trim().length > 0);
  if (notes.length === 0) return undefined;
  if (notes.length === 1) return notes[0];
  return notes.map((note) => note.trim()).join('\n\n---\n\n');
}

/**
 * Best-effort line-indexed merge when full `sourceText` isn't available (e.g.
 * merging two overlapping VS Code selections from an unopened file).
 */
function mergePinTextsByLine(
  colliding: readonly CodeRangePin[],
  request: PinRangeRequest,
  mergedStartLine: number,
  mergedEndLine: number,
): string | undefined {
  const lineMap = new Map<number, string>();
  const items: Array<{ startLine: number; endLine?: number; text?: string }> = [
    ...colliding,
    request,
  ];
  for (const item of items) {
    if (!item.text) continue;
    const itemEnd = item.endLine ?? item.startLine;
    const span = itemEnd - item.startLine + 1;
    const lines = item.text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length !== span) {
      return undefined;
    }
    for (let i = 0; i < span; i += 1) {
      const lineNum = item.startLine + i;
      const existing = lineMap.get(lineNum);
      if (existing === undefined || lines[i]!.length > existing.length) {
        lineMap.set(lineNum, lines[i]!);
      }
    }
  }
  const merged: string[] = [];
  for (let lineNum = mergedStartLine; lineNum <= mergedEndLine; lineNum += 1) {
    const line = lineMap.get(lineNum);
    if (line === undefined) return undefined;
    merged.push(line);
  }
  return merged.join('\n');
}

/** Normalize an editor selection payload into a `PinRangeRequest`. */
export function selectionToPinRequest(selection: {
  readonly startLine: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly text?: string;
}): PinRangeRequest {
  const endLine = selection.endLine ?? selection.startLine;
  const hasCols =
    selection.startColumn !== undefined && selection.endColumn !== undefined;
  return {
    startLine: selection.startLine,
    ...(endLine !== selection.startLine ? { endLine } : {}),
    ...(hasCols
      ? {
          startColumn: selection.startColumn,
          endColumn: selection.endColumn,
        }
      : {}),
    ...(selection.text !== undefined ? { text: selection.text } : {}),
  };
}

/**
 * Determine how `request` interacts with existing range pins for the same file.
 * Overlapping pins (including same-line partial spans) are merged into a single
 * union pin, while adjacent non-overlapping ranges stay separate.
 */
export function planPinMerge(
  existingPins: readonly CodeRangePin[],
  request: PinRangeRequest,
  sourceText?: string,
): PinMergePlan {
  const colliding = sortPins(
    existingPins.filter((pin) => rangesOverlapLines(pin, request)),
  );

  if (colliding.length === 0) {
    return {
      kind: 'none',
      colliding: [],
      merged: request,
    };
  }

  const primary = colliding.find((pin) => (pin.note?.trim().length ?? 0) > 0) ?? colliding[0]!;

  if (colliding.length === 1 && rangeCovers(colliding[0]!, request)) {
    const existing = colliding[0]!;
    return {
      kind: 'covered',
      colliding,
      merged: {
        startLine: existing.startLine,
        ...(existing.endLine !== undefined ? { endLine: existing.endLine } : {}),
        ...(existing.startColumn !== undefined
          ? { startColumn: existing.startColumn }
          : {}),
        ...(existing.endColumn !== undefined
          ? { endColumn: existing.endColumn }
          : {}),
        ...(existing.text !== undefined ? { text: existing.text } : {}),
      },
      ...(existing.note !== undefined ? { note: existing.note } : {}),
      primaryId: existing.id,
    };
  }

  const all: RangeLike[] = [request, ...colliding];

  let startLine = all[0]!.startLine;
  let startLineOnly = isLineOnlyRange(all[0]!);
  let startCol = startLineOnly ? 1 : all[0]!.startColumn!;

  let endLine = all[0]!.endLine ?? all[0]!.startLine;
  let endLineOnly = isLineOnlyRange(all[0]!);
  let endCol = endLineOnly ? Number.POSITIVE_INFINITY : all[0]!.endColumn!;

  for (const item of all.slice(1)) {
    const itemLineOnly = isLineOnlyRange(item);
    const itemStartCol = itemLineOnly ? 1 : item.startColumn!;
    if (
      item.startLine < startLine ||
      (item.startLine === startLine &&
        (itemStartCol < startCol || (itemStartCol === startCol && itemLineOnly)))
    ) {
      startLine = item.startLine;
      startCol = itemStartCol;
      startLineOnly = itemLineOnly;
    }

    const itemEndLine = item.endLine ?? item.startLine;
    const itemEndCol = itemLineOnly ? Number.POSITIVE_INFINITY : item.endColumn!;
    if (
      itemEndLine > endLine ||
      (itemEndLine === endLine &&
        (itemEndCol > endCol || (itemEndCol === endCol && itemLineOnly)))
    ) {
      endLine = itemEndLine;
      endCol = itemEndCol;
      endLineOnly = itemLineOnly;
    }
  }

  let finalStartCol: number | undefined;
  let finalEndCol: number | undefined;
  if (!startLineOnly && !endLineOnly) {
    finalStartCol = startCol;
    finalEndCol = endCol;
  } else if (startLineOnly && !endLineOnly) {
    finalStartCol = 1;
    finalEndCol = endCol;
  } else if (!startLineOnly && endLineOnly && sourceText !== undefined) {
    const len = lineLengthAt(sourceText, endLine);
    if (len !== undefined && (endLine > startLine || len >= startCol)) {
      finalStartCol = startCol;
      finalEndCol = len;
    }
  }

  const rangeFields: RangeLike = {
    startLine,
    ...(endLine !== startLine ? { endLine } : {}),
    ...(finalStartCol !== undefined && finalEndCol !== undefined
      ? { startColumn: finalStartCol, endColumn: finalEndCol }
      : {}),
  };

  const slicedText =
    sourceText !== undefined
      ? slicePinText(sourceText, rangeFields)
      : mergePinTextsByLine(colliding, request, startLine, endLine);
  const fallbackText = request.text ?? primary.text;
  const mergedText = slicedText ?? fallbackText;
  const note = mergePinNotes(colliding);

  return {
    kind: 'merge',
    colliding,
    merged: {
      ...rangeFields,
      ...(mergedText !== undefined ? { text: mergedText } : {}),
    },
    ...(note !== undefined ? { note } : {}),
    primaryId: primary.id,
  };
}

export function pinRangeLabel(
  pin: Pick<CodePin, 'startLine' | 'endLine' | 'startColumn' | 'endColumn'>,
): string {
  if (pin.startLine === undefined) {
    return '';
  }
  const endLine = pin.endLine ?? pin.startLine;
  const sc = pin.startColumn;
  const ec = pin.endColumn;
  if (endLine !== pin.startLine) {
    if (sc !== undefined && ec !== undefined) {
      return `L${pin.startLine}:${sc}-L${endLine}:${ec}`;
    }
    return `L${pin.startLine}-${endLine}`;
  }
  if (sc !== undefined && ec !== undefined) {
    return `L${pin.startLine}:${sc}-${ec}`;
  }
  return `L${pin.startLine}`;
}

export function noteFirstLineLabel(note: string | undefined): string {
  const firstLine = (note ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return 'Notes';
  }
  const plain = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^[-*>]\s*/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || 'Notes';
}

export function formatPinBlock(pin: CodePin): string {
  const pathPin = isPathPin(pin);
  const label = pathPin ? '' : pinRangeLabel(pin);
  const attrList = [`path="${escapeXmlAttr(pin.path)}"`];
  if (pathPin) {
    attrList.push(`kind="${pin.kind === 'dir' ? 'dir' : 'file'}"`);
  } else if (label) {
    attrList.push(`range="${escapeXmlAttr(label)}"`);
  }
  const attrs = attrList.join(' ');
  const parts: string[] = [];
  if (pin.text && pin.text.trim().length > 0) {
    const body = pin.text.trimEnd();
    const fence = safeBacktickFence(body);
    const lang = fileExtension(pin.path);
    parts.push(`${fence}${lang}\n${body}\n${fence}`);
  }
  if (pin.note && pin.note.trim().length > 0) {
    const note = pin.note.trim();
    const startsBlock =
      note.includes('\n') ||
      /^(?:`{3,}|~{3,}|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|\|)/.test(note);
    parts.push(startsBlock ? `Note:\n${note}` : `Note: ${note}`);
  }
  if (parts.length === 0) {
    return `<attached_pin ${attrs} />`;
  }
  return `<attached_pin ${attrs}>\n${parts.join('\n')}\n</attached_pin>`;
}

export function safeBacktickFence(text: string): string {
  let maxRun = 0;
  const re = /`{3,}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sortPins<T extends CodePin>(pins: readonly T[]): T[] {
  return [...pins].sort(
    (a, b) =>
      (a.startLine ?? 0) - (b.startLine ?? 0) ||
      a.id.localeCompare(b.id, undefined, { numeric: true }),
  );
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine?: number;
}

/**
 * Parse a `line` or `start-end` fragment (e.g. `42`, `L10`, `1429-1436`,
 * `L10-L25`, `L120:1-275`, or `L10:2-L26:45`) into a line range.
 */
export function parseLineRangeFragment(
  fragment: string | undefined,
): LineRange | undefined {
  if (!fragment) return undefined;
  const trimmed = fragment.trim();
  const fullMatch = /^L?(\d+):\d+\s*-\s*L?(\d+):\d+$/i.exec(trimmed);
  if (fullMatch) {
    const start = Number(fullMatch[1]);
    const end = Number(fullMatch[2]);
    if (!Number.isFinite(start) || start < 1) return undefined;
    if (!Number.isFinite(end) || end < 1) return { startLine: start };
    const low = Math.min(start, end);
    const high = Math.max(start, end);
    return high === low ? { startLine: low } : { startLine: low, endLine: high };
  }
  const colMatch = /^L?(\d+):\d+-\d+$/i.exec(trimmed);
  if (colMatch) {
    const start = Number(colMatch[1]);
    return Number.isFinite(start) && start >= 1
      ? { startLine: start }
      : undefined;
  }
  const match = /^L?(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(trimmed);
  if (!match) return undefined;
  const start = Number(match[1]);
  if (!Number.isFinite(start) || start < 1) return undefined;
  if (!match[2]) {
    return { startLine: start };
  }
  const end = Number(match[2]);
  if (!Number.isFinite(end) || end < 1) {
    return { startLine: start };
  }
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return high === low ? { startLine: low } : { startLine: low, endLine: high };
}

/**
 * Parse a `line` / `lineStart-lineEnd` fragment from a markdown `file://` chip.
 */
export function parseLineFragment(
  fragment: string | undefined,
): number | undefined {
  return parseLineRangeFragment(fragment)?.startLine;
}
