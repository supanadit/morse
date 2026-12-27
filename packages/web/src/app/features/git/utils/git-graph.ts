import type { GitCommit, GitFileStatus } from '@morse/protocol';
import { fileIconKind, type FileIconKind } from '@shared/utils/file-tree';
import { changeKind, type ChangeKind } from '@shared/domain/git-status';

export type GraphY = 0 | 0.5 | 1;

export interface GraphEdge {
  readonly fromLane: number;
  readonly fromY: GraphY;
  readonly toLane: number;
  readonly toY: GraphY;
  readonly color: number;
  readonly dashed?: boolean;
}

export interface GraphRow {
  readonly lane: number;
  readonly color: number;
  readonly edges: readonly GraphEdge[];
  readonly width: number;
}

export interface GraphLayout {
  readonly rows: readonly GraphRow[];
  readonly laneCount: number;
}

export interface ProjectedCommit extends GitCommit {
  readonly dashedParents?: readonly string[];
}

/**
 * Assigns each commit a lane and the SVG edges crossing its row (newest first).
 * Each active lane tracks the next parent commit hash waiting to claim it.
 */
export function layoutGraph(
  commits: readonly ProjectedCommit[],
): GraphLayout {
  const lanes: Array<string | undefined> = [];
  const rows: GraphRow[] = [];
  let laneCount = 0;

  for (const commit of commits) {
    const before = lanes.slice();
    const incoming: number[] = [];
    for (let i = 0; i < lanes.length; i += 1) {
      if (lanes[i] === commit.hash) {
        incoming.push(i);
      }
    }

    const lane = incoming.length > 0 ? incoming[0]! : firstFree(lanes);
    lanes[lane] = undefined;
    for (let i = 1; i < incoming.length; i += 1) {
      lanes[incoming[i]!] = undefined;
    }

    const edges: GraphEdge[] = [];
    for (let i = 0; i < before.length; i += 1) {
      if (before[i] !== undefined && lanes[i] === before[i]) {
        edges.push({ fromLane: i, fromY: 0, toLane: i, toY: 1, color: i });
      }
    }
    if (before[lane] === commit.hash) {
      edges.push({
        fromLane: lane,
        fromY: 0,
        toLane: lane,
        toY: 0.5,
        color: lane,
      });
    }
    for (const source of incoming) {
      if (source !== lane) {
        edges.push({
          fromLane: source,
          fromY: 0,
          toLane: lane,
          toY: 0.5,
          color: source,
        });
      }
    }

    const dashedParents = commit.dashedParents;
    for (let i = 0; i < commit.parents.length; i += 1) {
      const parent = commit.parents[i]!;
      let target = existingLane(lanes, parent, lane);
      if (target === -1) {
        target = i === 0 ? lane : firstFree(lanes);
      }
      lanes[target] = parent;
      edges.push({
        fromLane: lane,
        fromY: 0.5,
        toLane: target,
        toY: 1,
        color: target,
        ...(dashedParents?.includes(parent) ? { dashed: true } : {}),
      });
    }

    laneCount = Math.max(laneCount, lanes.length);
    const widthBefore = before.reduce(
      (w, held, idx) => (held === undefined ? w : Math.max(w, idx + 1)),
      0,
    );
    const widthAfter = edges.reduce(
      (w, edge) => (edge.toY === 1 ? Math.max(w, edge.toLane + 1) : w),
      0,
    );
    rows.push({
      lane,
      color: lane,
      edges,
      width: Math.max(widthBefore, widthAfter, lane + 1),
    });
  }

  return { rows, laneCount };
}

/**
 * Re-links a filtered subset of commits to their nearest visible ancestors,
 * marking skipped links as `dashedParents` so the graph stays connected.
 */
export function projectLog(
  all: readonly GitCommit[],
  matches: readonly GitCommit[],
): ProjectedCommit[] {
  if (matches.length === all.length) {
    return [...all];
  }
  const visible = new Set(matches.map((c) => c.hash));
  const byHash = new Map(all.map((c) => [c.hash, c]));
  const cache = new Map<string, Set<string>>();

  const nearest = (hash: string): Set<string> => {
    const cached = cache.get(hash);
    if (cached) return cached;
    const found = new Set<string>();
    const seen = new Set<string>();
    const walk = (parent: string): void => {
      if (visible.has(parent)) {
        found.add(parent);
        return;
      }
      if (seen.has(parent)) return;
      seen.add(parent);
      for (const next of byHash.get(parent)?.parents ?? []) {
        walk(next);
      }
    };
    for (const parent of byHash.get(hash)?.parents ?? []) {
      walk(parent);
    }
    cache.set(hash, found);
    return found;
  };

  return matches.map((commit) => {
    const parents = [...nearest(commit.hash)];
    const direct = new Set(commit.parents.filter((p) => visible.has(p)));
    const dashedParents = parents.filter((p) => !direct.has(p));
    return {
      ...commit,
      parents,
      ...(dashedParents.length > 0 ? { dashedParents } : {}),
    };
  });
}

export type RefBadgeKind = 'head' | 'tag' | 'remote' | 'branch';

export function refBadgeKind(ref: string): RefBadgeKind {
  if (ref.startsWith('HEAD -> ') || ref === 'HEAD') return 'head';
  if (ref.startsWith('tag: ')) return 'tag';
  if (ref.includes('/')) return 'remote';
  return 'branch';
}

export function refBadgeLabel(ref: string): string {
  if (ref.startsWith('HEAD -> ')) return ref.slice('HEAD -> '.length);
  if (ref.startsWith('tag: ')) return ref.slice('tag: '.length);
  return ref;
}

export interface BranchTreeRow {
  readonly key: string;
  readonly label: string;
  readonly depth: number;
  readonly isFolder: boolean;
  readonly refName?: string;
}

interface MutableBranchFolder {
  readonly key: string;
  readonly label: string;
  readonly folders: Map<string, MutableBranchFolder>;
  readonly leaves: Array<{ label: string; refName: string }>;
}

/**
 * Groups slash-delimited branch names (e.g. `feat/a`, `feat/b`, `main`) into a
 * collapsible folder/leaf row list respecting `expandedKeys`.
 */
export function buildBranchTree(
  refs: readonly string[],
  prefixKey: string,
  expandedKeys: ReadonlySet<string>,
): BranchTreeRow[] {
  const root: MutableBranchFolder = {
    key: prefixKey,
    label: '',
    folders: new Map(),
    leaves: [],
  };

  for (const ref of refs) {
    const parts = ref.split('/').filter((p) => p.length > 0);
    if (parts.length <= 1) {
      root.leaves.push({ label: ref, refName: ref });
      continue;
    }
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      const folderKey = `${node.key}/${seg}`;
      let child = node.folders.get(seg);
      if (!child) {
        child = { key: folderKey, label: seg, folders: new Map(), leaves: [] };
        node.folders.set(seg, child);
      }
      node = child;
    }
    node.leaves.push({ label: parts.at(-1)!, refName: ref });
  }

  const out: BranchTreeRow[] = [];
  const visit = (folder: MutableBranchFolder, depth: number) => {
    for (const leaf of folder.leaves) {
      out.push({
        key: `${prefixKey}:ref:${leaf.refName}`,
        label: leaf.label,
        depth,
        isFolder: false,
        refName: leaf.refName,
      });
    }
    const subFolders = [...folder.folders.values()].sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const sub of subFolders) {
      out.push({
        key: sub.key,
        label: sub.label,
        depth,
        isFolder: true,
      });
      if (expandedKeys.has(sub.key)) {
        visit(sub, depth + 1);
      }
    }
  };

  visit(root, 0);
  return out;
}

export interface CommitFileTreeRow {
  readonly key: string;
  readonly label: string;
  readonly depth: number;
  readonly isFolder: boolean;
  readonly fileCount?: number;
  readonly path?: string;
  readonly kind?: ChangeKind;
  readonly iconKind: FileIconKind;
}

interface MutableFileDir {
  readonly key: string;
  readonly label: string;
  readonly dirs: Map<string, MutableFileDir>;
  readonly files: Array<{ label: string; path: string; kind: ChangeKind }>;
  count: number;
}

/**
 * Builds a collapsible OpenIDEA-style directory tree for files changed in a
 * commit, showing file counts per folder and per-file vector icon + git badge.
 */
export function buildCommitFileTree(
  files: readonly GitFileStatus[],
  collapsedDirs: ReadonlySet<string>,
): CommitFileTreeRow[] {
  const root: MutableFileDir = {
    key: '',
    label: '',
    dirs: new Map(),
    files: [],
    count: 0,
  };

  for (const file of files) {
    const kind = changeKind(file.status) ?? 'M';
    const parts = file.path.split('/').filter((p) => p.length > 0);
    if (parts.length === 0) continue;
    root.count += 1;
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      const nextKey = node.key ? `${node.key}/${seg}` : seg;
      let child = node.dirs.get(seg);
      if (!child) {
        child = { key: nextKey, label: seg, dirs: new Map(), files: [], count: 0 };
        node.dirs.set(seg, child);
      }
      child.count += 1;
      node = child;
    }
    node.files.push({ label: parts.at(-1)!, path: file.path, kind });
  }

  const out: CommitFileTreeRow[] = [];
  const visit = (dir: MutableFileDir, depth: number) => {
    const subDirs = [...dir.dirs.values()].sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const sub of subDirs) {
      const expanded = !collapsedDirs.has(sub.key);
      out.push({
        key: `dir:${sub.key}`,
        label: sub.label,
        depth,
        isFolder: true,
        fileCount: sub.count,
        path: sub.key,
        iconKind: expanded ? 'folder-open' : 'folder',
      });
      if (expanded) {
        visit(sub, depth + 1);
      }
    }
    const sortedFiles = [...dir.files].sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const f of sortedFiles) {
      out.push({
        key: `file:${f.path}`,
        label: f.label,
        depth,
        isFolder: false,
        path: f.path,
        kind: f.kind,
        iconKind: fileIconKind(f.path, false),
      });
    }
  };

  visit(root, 0);
  return out;
}

export function formatCommitShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatCommitFullDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function firstFree(lanes: Array<string | undefined>): number {
  const idx = lanes.indexOf(undefined);
  return idx === -1 ? lanes.length : idx;
}

function existingLane(
  lanes: Array<string | undefined>,
  parent: string,
  skip: number,
): number {
  for (let i = 0; i < lanes.length; i += 1) {
    if (i !== skip && lanes[i] === parent) return i;
  }
  return -1;
}
