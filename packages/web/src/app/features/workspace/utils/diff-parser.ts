/**
 * Pure unified-diff parser producing structured rows for both unified and
 * split (side-by-side) diff views in the CodeMirror viewer.
 */

export interface DiffChangeRange {
  readonly start: number;
  readonly end: number;
}

export interface DiffRow {
  readonly kind: 'context' | 'add' | 'del';
  readonly text: string;
  readonly oldLine?: number;
  readonly newLine?: number;
  /** Position in the new file so deleted blocks still anchor to a pin line. */
  readonly newAnchor?: number;
  /** New-file range of the contiguous add/del block containing this row. */
  readonly change?: DiffChangeRange;
}

export interface DiffHunk {
  readonly header: string;
  readonly rows: DiffRow[];
}

export interface ParsedDiff {
  readonly hunks: DiffHunk[];
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export interface HunkRow {
  readonly kind: 'hunk';
  readonly text: string;
}

export type UnifiedRow = DiffRow | HunkRow;

export interface SplitRow {
  readonly hunk?: string;
  readonly left?: DiffRow;
  readonly right?: DiffRow;
}

export type FileDiffChangeKind = 'added' | 'modified';

export interface FileDiffGutterEntry {
  readonly change?: FileDiffChangeKind;
  readonly deletedAbove?: number;
  readonly deletedBelow?: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiff(text: string): ParsedDiff {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  let binary = false;

  const lines = text.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }

  for (const line of lines) {
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      binary = true;
      continue;
    }
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      current = { header: line, rows: [] };
      hunks.push(current);
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      continue;
    }
    if (!current || line.startsWith('\\')) {
      continue;
    }
    const sign = line.charAt(0);
    const body = line.slice(1);
    if (sign === '+') {
      current.rows.push({ kind: 'add', text: body, newLine, newAnchor: newLine });
      newLine += 1;
      additions += 1;
    } else if (sign === '-') {
      current.rows.push({ kind: 'del', text: body, oldLine, newAnchor: newLine });
      oldLine += 1;
      deletions += 1;
    } else if (sign === ' ') {
      current.rows.push({
        kind: 'context',
        text: body,
        oldLine,
        newLine,
        newAnchor: newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  for (const hunk of hunks) {
    tagChangeBlocks(hunk.rows);
  }

  return { hunks, additions, deletions, binary };
}

function tagChangeBlocks(rows: DiffRow[]): void {
  let index = 0;
  while (index < rows.length) {
    if (rows[index]!.kind === 'context') {
      index += 1;
      continue;
    }
    let endIndex = index;
    while (endIndex < rows.length && rows[endIndex]!.kind !== 'context') {
      endIndex += 1;
    }
    let startLine: number | undefined;
    let endLine: number | undefined;
    for (let k = index; k < endIndex; k += 1) {
      const anchor = rows[k]!.newAnchor;
      if (anchor === undefined) continue;
      startLine = startLine === undefined ? anchor : Math.min(startLine, anchor);
      endLine = endLine === undefined ? anchor : Math.max(endLine, anchor);
    }
    if (startLine !== undefined && endLine !== undefined) {
      const range: DiffChangeRange = { start: startLine, end: endLine };
      for (let k = index; k < endIndex; k += 1) {
        rows[k] = { ...rows[k]!, change: range };
      }
    }
    index = endIndex;
  }
}

export function unifiedRows(parsed: ParsedDiff): UnifiedRow[] {
  const out: UnifiedRow[] = [];
  for (const hunk of parsed.hunks) {
    out.push({ kind: 'hunk', text: hunk.header });
    for (const row of hunk.rows) {
      out.push(row);
    }
  }
  return out;
}

export function splitRows(parsed: ParsedDiff): SplitRow[] {
  const out: SplitRow[] = [];
  for (const hunk of parsed.hunks) {
    out.push({ hunk: hunk.header });
    let i = 0;
    while (i < hunk.rows.length) {
      const row = hunk.rows[i]!;
      if (row.kind === 'context') {
        out.push({ left: row, right: row });
        i += 1;
        continue;
      }
      const dels: DiffRow[] = [];
      const adds: DiffRow[] = [];
      while (i < hunk.rows.length && hunk.rows[i]!.kind !== 'context') {
        const cur = hunk.rows[i]!;
        if (cur.kind === 'del') dels.push(cur);
        else adds.push(cur);
        i += 1;
      }
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k += 1) {
        out.push({ left: dels[k], right: adds[k] });
      }
    }
  }
  return out;
}

/** Represent an untracked file as a single all-added unified diff. */
export function addedFileDiff(content: string): string {
  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return '';
  }
  return [
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
}

/**
 * Map a parsed unified diff onto 1-based new-file line numbers for VS Code-style
 * gutter indicators (added = green bar, modified = blue bar, pure deletions =
 * red marker above line 1 or below the preceding surviving line).
 */
export function computeFileDiffGutter(
  parsed: ParsedDiff,
  totalLines?: number,
): Map<number, FileDiffGutterEntry> {
  const out = new Map<number, FileDiffGutterEntry>();
  if (
    parsed.binary ||
    parsed.hunks.length === 0 ||
    (totalLines !== undefined && totalLines <= 0)
  ) {
    return out;
  }

  const merge = (line: number, patch: Partial<FileDiffGutterEntry>): void => {
    const prev = out.get(line);
    out.set(line, {
      ...prev,
      ...patch,
      ...(prev?.deletedAbove !== undefined || patch.deletedAbove !== undefined
        ? { deletedAbove: (prev?.deletedAbove ?? 0) + (patch.deletedAbove ?? 0) }
        : {}),
      ...(prev?.deletedBelow !== undefined || patch.deletedBelow !== undefined
        ? { deletedBelow: (prev?.deletedBelow ?? 0) + (patch.deletedBelow ?? 0) }
        : {}),
    });
  };

  for (const hunk of parsed.hunks) {
    let i = 0;
    while (i < hunk.rows.length) {
      if (hunk.rows[i]!.kind === 'context') {
        i += 1;
        continue;
      }
      const dels: DiffRow[] = [];
      const adds: DiffRow[] = [];
      while (i < hunk.rows.length && hunk.rows[i]!.kind !== 'context') {
        const row = hunk.rows[i]!;
        if (row.kind === 'del') dels.push(row);
        else adds.push(row);
        i += 1;
      }

      if (adds.length > 0) {
        const change: FileDiffChangeKind = dels.length > 0 ? 'modified' : 'added';
        for (const row of adds) {
          const line = row.newLine;
          if (
            line !== undefined &&
            line >= 1 &&
            (totalLines === undefined || line <= totalLines)
          ) {
            merge(line, { change });
          }
        }
      } else if (dels.length > 0) {
        const anchor = dels[0]!.newAnchor;
        if (anchor === undefined) continue;
        if (anchor <= 1) {
          merge(1, { deletedAbove: dels.length });
        } else {
          const target = anchor - 1;
          if (target >= 1 && (totalLines === undefined || target <= totalLines)) {
            merge(target, { deletedBelow: dels.length });
          }
        }
      }
    }
  }

  return out;
}
