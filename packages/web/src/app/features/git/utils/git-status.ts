import type { GitFileStatus, GitStatus } from '@morse/protocol';

/** Single-letter badge shown on explorer entries, file tabs, and change rows. */
export type ChangeKind = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

export interface GitChangeItem {
  readonly path: string;
  readonly kind: ChangeKind;
  readonly status: string;
}

export interface GitChangeGroup {
  readonly id: 'staged' | 'unstaged';
  readonly label: string;
  readonly rows: readonly GitChangeItem[];
}

export function isConflict(code: string): boolean {
  return code.includes('U') || code === 'AA' || code === 'DD';
}

export function changeKind(code: string): ChangeKind | undefined {
  if (code === '??') return 'U';
  if (isConflict(code)) return 'C';
  if (code.includes('R') || code.includes('C')) return 'R';
  if (code.includes('D')) return 'D';
  if (code.includes('A')) return 'A';
  if (code.includes('M') || code.includes('T')) return 'M';
  return undefined;
}

function letterKind(letter: string | undefined): ChangeKind | undefined {
  switch (letter) {
    case '?':
      return 'U';
    case 'M':
    case 'T':
      return 'M';
    case 'A':
      return 'A';
    case 'D':
      return 'D';
    case 'R':
    case 'C':
      return 'R';
    default:
      return undefined;
  }
}

/** True when the git index holds a staged change for this porcelain code. */
export function isStaged(code: string): boolean {
  if (isConflict(code)) return false;
  const index = code[0];
  return index !== undefined && index !== ' ' && index !== '?';
}

/** True when the working tree has an unstaged or untracked change. */
export function isUnstaged(code: string): boolean {
  if (isConflict(code) || code === '??') return true;
  const worktree = code[1];
  return worktree !== undefined && worktree !== ' ' && worktree !== '?';
}

export function stagedKind(code: string): ChangeKind | undefined {
  return letterKind(code[0]);
}

export function unstagedKind(code: string): ChangeKind | undefined {
  if (code === '??') return 'U';
  if (isConflict(code)) return 'C';
  return letterKind(code[1]);
}

/**
 * Split porcelain file statuses into sorted Staged and Unstaged lists,
 * optionally filtered by a case-insensitive substring query.
 */
export function partitionGitChanges(
  files: readonly GitFileStatus[],
  filter = '',
): { staged: GitChangeItem[]; unstaged: GitChangeItem[] } {
  const query = filter.trim().toLowerCase();
  const staged: GitChangeItem[] = [];
  const unstaged: GitChangeItem[] = [];

  for (const file of files) {
    if (query.length > 0 && !file.path.toLowerCase().includes(query)) {
      continue;
    }
    if (isStaged(file.status)) {
      const kind = stagedKind(file.status) ?? changeKind(file.status) ?? 'M';
      staged.push({ path: file.path, kind, status: file.status });
    }
    if (isUnstaged(file.status)) {
      const kind = unstagedKind(file.status) ?? changeKind(file.status) ?? 'M';
      unstaged.push({ path: file.path, kind, status: file.status });
    }
  }

  const byPath = (a: GitChangeItem, b: GitChangeItem) =>
    a.path.localeCompare(b.path, undefined, { sensitivity: 'base' });
  staged.sort(byPath);
  unstaged.sort(byPath);

  return { staged, unstaged };
}

export function statusByPath(
  status: GitStatus | undefined,
): Map<string, ChangeKind> {
  const map = new Map<string, ChangeKind>();
  for (const file of status?.files ?? []) {
    const kind = changeKind(file.status);
    if (kind) {
      map.set(file.path, kind);
    }
  }
  return map;
}

export interface DirChangeSummary {
  /** Total changed descendant files inside this directory. */
  readonly count: number;
  /** Highest-severity change kind among descendants (C > D > M > R > A > U). */
  readonly dominantKind: ChangeKind;
  /** Per-kind counts for breakdown tooltips. */
  readonly counts: Readonly<Partial<Record<ChangeKind, number>>>;
  /** Changed file paths inside this directory (sorted). */
  readonly files: readonly string[];
}

const CHANGE_KIND_PRIORITY: readonly ChangeKind[] = ['C', 'D', 'M', 'R', 'A', 'U'];
const CHANGE_KIND_RANK: Readonly<Record<ChangeKind, number>> = {
  C: 0,
  D: 1,
  M: 2,
  R: 3,
  A: 4,
  U: 5,
};

/**
 * Aggregate per-file git change kinds up every ancestor directory so collapsed
 * explorer folders can show count, dominant status color, and a file breakdown.
 */
export function dirStatusByPath(
  fileStatuses: ReadonlyMap<string, ChangeKind>,
): Map<string, DirChangeSummary> {
  const buckets = new Map<
    string,
    {
      count: number;
      dominantKind: ChangeKind;
      counts: Partial<Record<ChangeKind, number>>;
      files: string[];
    }
  >();

  for (const [rawPath, kind] of fileStatuses) {
    const parts = rawPath.split('/').filter((segment) => segment.length > 0);
    if (parts.length < 2) continue;

    let dir = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      dir = dir ? `${dir}/${parts[i]!}` : parts[i]!;
      let bucket = buckets.get(dir);
      if (!bucket) {
        bucket = {
          count: 0,
          dominantKind: kind,
          counts: {},
          files: [],
        };
        buckets.set(dir, bucket);
      }
      bucket.count += 1;
      bucket.counts[kind] = (bucket.counts[kind] ?? 0) + 1;
      if (CHANGE_KIND_RANK[kind] < CHANGE_KIND_RANK[bucket.dominantKind]) {
        bucket.dominantKind = kind;
      }
      bucket.files.push(rawPath);
    }
  }

  const out = new Map<string, DirChangeSummary>();
  for (const [dir, bucket] of buckets) {
    bucket.files.sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
    out.set(dir, bucket);
  }
  return out;
}

/**
 * Format a compact hover tooltip describing changed descendants inside `dirPath`.
 */
export function formatDirChangeSummary(
  dirPath: string,
  summary: DirChangeSummary,
  fileStatuses: ReadonlyMap<string, ChangeKind>,
  maxFiles = 12,
): string {
  const breakdown = CHANGE_KIND_PRIORITY.filter(
    (kind) => (summary.counts[kind] ?? 0) > 0,
  )
    .map((kind) => `${summary.counts[kind]}${kind}`)
    .join(', ');
  const label = summary.count === 1 ? '1 changed file' : `${summary.count} changed files`;
  const lines = [`${dirPath} — ${label} (${breakdown})`];
  const prefix = `${dirPath}/`;
  const shown = summary.files.slice(0, maxFiles);
  for (const filePath of shown) {
    const rel = filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
    const kind = fileStatuses.get(filePath);
    lines.push(kind ? `• ${rel} (${kind})` : `• ${rel}`);
  }
  const remaining = summary.files.length - shown.length;
  if (remaining > 0) {
    lines.push(`… and ${remaining} more`);
  }
  return lines.join('\n');
}
