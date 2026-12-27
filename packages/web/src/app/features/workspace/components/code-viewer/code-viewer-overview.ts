import type { FileDiffGutterEntry } from '@features/workspace/utils/diff-parser';
import { pinRangeLabel, type CodeRangePin } from '@features/workspace/utils/pin';
import { bandCandidates, type DiffDocument } from './code-viewer-diff';

export type OverviewMarkerKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'pin'
  | 'jump'
  | 'search'
  | 'search-current';

export interface OverviewSegment {
  readonly key: string;
  readonly kind: OverviewMarkerKind;
  readonly lane: 'git' | 'meta';
  readonly startLine: number;
  readonly endLine: number;
  readonly topPct: number;
  readonly heightPct: number;
  readonly label: string;
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function lineSpanMetrics(
  startLine: number,
  endLine: number,
  totalLines: number,
  docRatio: number,
): { topPct: number; heightPct: number } {
  const safeTotal = Math.max(1, totalLines);
  const ratio = Math.max(0.05, Math.min(1, docRatio));
  const clampedStart = Math.max(1, Math.min(startLine, safeTotal));
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, safeTotal));
  const topPct = clampPct(((clampedStart - 1) / safeTotal) * ratio * 100);
  const heightPct = clampPct(
    ((clampedEnd - clampedStart + 1) / safeTotal) * ratio * 100,
  );
  return { topPct, heightPct };
}

function rangeSuffix(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

function mergeContiguousLines(
  entries: readonly { line: number; kind: 'added' | 'modified' | 'deleted' }[],
  totalLines: number,
  docRatio: number,
): OverviewSegment[] {
  if (entries.length === 0) return [];
  const sorted = [...entries].sort((a, b) => a.line - b.line);
  const out: OverviewSegment[] = [];
  let runKind = sorted[0]!.kind;
  let runStart = sorted[0]!.line;
  let runEnd = sorted[0]!.line;

  const flush = () => {
    const { topPct, heightPct } = lineSpanMetrics(
      runStart,
      runEnd,
      totalLines,
      docRatio,
    );
    const prefix =
      runKind === 'added'
        ? 'Added'
        : runKind === 'modified'
          ? 'Changed'
          : 'Removed';
    out.push({
      key: `git:${runKind}:${runStart}:${runEnd}`,
      kind: runKind,
      lane: 'git',
      startLine: runStart,
      endLine: runEnd,
      topPct,
      heightPct,
      label: `${prefix} ${rangeSuffix(runStart, runEnd)}`,
    });
  };

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur.kind === runKind && cur.line <= runEnd + 1) {
      runEnd = Math.max(runEnd, cur.line);
    } else {
      flush();
      runKind = cur.kind;
      runStart = cur.line;
      runEnd = cur.line;
    }
  }
  flush();
  return out;
}

function buildSearchOverviewSegments(
  searchLines: readonly number[] | undefined,
  currentSearchLine: number | null | undefined,
  totalLines: number,
  docRatio: number,
): OverviewSegment[] {
  if (!searchLines || searchLines.length === 0 || totalLines <= 0) {
    return [];
  }
  const unique = [...new Set(searchLines)].sort((a, b) => a - b);
  const out: OverviewSegment[] = [];
  for (const line of unique) {
    const isCurrent = currentSearchLine === line;
    const { topPct } = lineSpanMetrics(line, line, totalLines, docRatio);
    out.push({
      key: `search:${isCurrent ? 'cur:' : ''}${line}`,
      kind: isCurrent ? 'search-current' : 'search',
      lane: 'meta',
      startLine: line,
      endLine: line,
      topPct,
      heightPct: 0,
      label: isCurrent ? `Current match L${line}` : `Match L${line}`,
    });
  }
  return out;
}

/**
 * Build merged overview-ruler segments for File preview mode from git gutter
 * markers, pinned ranges, active jump-to-line range, and search matches.
 */
export function buildFileOverviewSegments(
  gutterMap: ReadonlyMap<number, FileDiffGutterEntry>,
  pins: readonly CodeRangePin[],
  jumpRange: LineRange | null,
  totalLines: number,
  docRatio = 1,
  searchLines?: readonly number[],
  currentSearchLine?: number | null,
): OverviewSegment[] {
  if (totalLines <= 0) return [];

  const changeLines: { line: number; kind: 'added' | 'modified' }[] = [];
  const deletedSegments: OverviewSegment[] = [];

  for (const [line, entry] of gutterMap) {
    if (entry.change) {
      changeLines.push({ line, kind: entry.change });
    }
    if (entry.deletedAbove) {
      const { topPct } = lineSpanMetrics(line, line, totalLines, docRatio);
      const count = entry.deletedAbove;
      deletedSegments.push({
        key: `git:del-above:${line}`,
        kind: 'deleted',
        lane: 'git',
        startLine: line,
        endLine: line,
        topPct,
        heightPct: 0,
        label:
          count === 1
            ? `1 removed line above L${line}`
            : `${count} removed lines above L${line}`,
      });
    }
    if (entry.deletedBelow) {
      const safeTotal = Math.max(1, totalLines);
      const ratio = Math.max(0.05, Math.min(1, docRatio));
      const topPct = clampPct((Math.min(line, safeTotal) / safeTotal) * ratio * 100);
      const count = entry.deletedBelow;
      deletedSegments.push({
        key: `git:del-below:${line}`,
        kind: 'deleted',
        lane: 'git',
        startLine: line,
        endLine: line,
        topPct,
        heightPct: 0,
        label:
          count === 1
            ? `1 removed line after L${line}`
            : `${count} removed lines after L${line}`,
      });
    }
  }

  const out: OverviewSegment[] = [
    ...mergeContiguousLines(changeLines, totalLines, docRatio),
    ...deletedSegments,
  ];

  for (const pin of pins) {
    const endLine = pin.endLine ?? pin.startLine;
    const { topPct, heightPct } = lineSpanMetrics(
      pin.startLine,
      endLine,
      totalLines,
      docRatio,
    );
    out.push({
      key: `pin:${pin.id}`,
      kind: 'pin',
      lane: 'meta',
      startLine: pin.startLine,
      endLine,
      topPct,
      heightPct,
      label: `Pinned ${pinRangeLabel(pin)}`,
    });
  }

  if (jumpRange) {
    const { topPct, heightPct } = lineSpanMetrics(
      jumpRange.startLine,
      jumpRange.endLine,
      totalLines,
      docRatio,
    );
    out.push({
      key: `jump:${jumpRange.startLine}:${jumpRange.endLine}`,
      kind: 'jump',
      lane: 'meta',
      startLine: jumpRange.startLine,
      endLine: jumpRange.endLine,
      topPct,
      heightPct,
      label: `Highlighted ${rangeSuffix(jumpRange.startLine, jumpRange.endLine)}`,
    });
  }

  out.push(
    ...buildSearchOverviewSegments(
      searchLines,
      currentSearchLine,
      totalLines,
      docRatio,
    ),
  );

  return out;
}

/**
 * Build merged overview-ruler segments for Unified and Split diff views.
 */
export function buildDiffOverviewSegments(
  mainDoc: DiffDocument,
  leftDoc: DiffDocument | undefined,
  pins: readonly CodeRangePin[],
  jumpRange: LineRange | null,
  docRatio = 1,
  searchLines?: readonly number[],
  currentSearchLine?: number | null,
): OverviewSegment[] {
  const totalLines = mainDoc.lines.length;
  if (totalLines <= 0) return [];

  const diffLines: { line: number; kind: 'added' | 'modified' | 'deleted' }[] = [];
  for (let i = 0; i < totalLines; i += 1) {
    const main = mainDoc.lines[i];
    const left = leftDoc?.lines[i];
    if (leftDoc) {
      const isAdd = main?.kind === 'add';
      const isDel = left?.kind === 'del';
      if (isAdd && isDel) {
        diffLines.push({ line: i + 1, kind: 'modified' });
      } else if (isAdd) {
        diffLines.push({ line: i + 1, kind: 'added' });
      } else if (isDel) {
        diffLines.push({ line: i + 1, kind: 'deleted' });
      }
    } else if (main?.kind === 'add') {
      diffLines.push({ line: i + 1, kind: 'added' });
    } else if (main?.kind === 'del') {
      diffLines.push({ line: i + 1, kind: 'deleted' });
    }
  }

  const out: OverviewSegment[] = mergeContiguousLines(
    diffLines,
    totalLines,
    docRatio,
  );

  for (const pin of pins) {
    const candidates = [
      ...bandCandidates(mainDoc, pin),
      ...(leftDoc ? bandCandidates(leftDoc, pin) : []),
    ].sort((a, b) => a.rank - b.rank);
    const best = candidates[0];
    if (!best) continue;
    const { topPct, heightPct } = lineSpanMetrics(
      best.startLine,
      best.endLine,
      totalLines,
      docRatio,
    );
    out.push({
      key: `pin:${pin.id}`,
      kind: 'pin',
      lane: 'meta',
      startLine: best.startLine,
      endLine: best.endLine,
      topPct,
      heightPct,
      label: `Pinned ${pinRangeLabel(pin)}`,
    });
  }

  if (jumpRange) {
    const { topPct, heightPct } = lineSpanMetrics(
      jumpRange.startLine,
      jumpRange.endLine,
      totalLines,
      docRatio,
    );
    out.push({
      key: `jump:${jumpRange.startLine}:${jumpRange.endLine}`,
      kind: 'jump',
      lane: 'meta',
      startLine: jumpRange.startLine,
      endLine: jumpRange.endLine,
      topPct,
      heightPct,
      label: `Highlighted ${rangeSuffix(jumpRange.startLine, jumpRange.endLine)}`,
    });
  }

  out.push(
    ...buildSearchOverviewSegments(
      searchLines,
      currentSearchLine,
      totalLines,
      docRatio,
    ),
  );

  return out;
}

/**
 * Compute the proportional viewport thumb metrics for an overview ruler.
 */
export function computeOverviewViewport(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): { topPct: number; heightPct: number; scrollable: boolean } {
  const safeClient = Math.max(0, clientHeight);
  const safeScroll = Math.max(safeClient, scrollHeight, 1);
  const scrollable = safeScroll > safeClient + 2;
  const heightPct = clampPct((safeClient / safeScroll) * 100);
  const maxTop = Math.max(0, 100 - heightPct);
  const topPct = Math.max(0, Math.min(maxTop, (scrollTop / safeScroll) * 100));
  return { topPct, heightPct, scrollable };
}
