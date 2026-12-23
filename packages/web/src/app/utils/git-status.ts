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
