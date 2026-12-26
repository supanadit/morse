import { describe, expect, it } from 'vitest';
import type { GitCommit } from '@morse/protocol';
import {
  buildBranchTree,
  buildCommitFileTree,
  layoutGraph,
  projectLog,
  refBadgeKind,
  refBadgeLabel,
} from './git-graph';

function makeCommit(hash: string, parents: string[] = []): GitCommit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    refs: [],
    author: 'Ada',
    date: '2026-11-29T12:00:00Z',
    subject: `commit ${hash}`,
  };
}

describe('git-graph utilities', () => {
  it('lays out linear and merge commits into compact lanes', () => {
    const commits = [
      makeCommit('m1', ['c2', 'b1']),
      makeCommit('b1', ['c1']),
      makeCommit('c2', ['c1']),
      makeCommit('c1', []),
    ];

    const layout = layoutGraph(commits);
    expect(layout.rows).toHaveLength(4);
    expect(layout.laneCount).toBe(2);
    expect(layout.rows[0]?.lane).toBe(0);
    expect(layout.rows[1]?.lane).toBe(1);
    expect(layout.rows[2]?.lane).toBe(0);
    // c2 converges into c1's existing lane (lane 1) instead of creating a duplicate lane.
    expect(
      layout.rows[2]?.edges.some((e) => e.fromLane === 0 && e.toLane === 1),
    ).toBe(true);
    expect(layout.rows[3]?.lane).toBe(1);
  });

  it('projects filtered commits with dashed ancestor edges', () => {
    const c3 = makeCommit('c3', ['c2']);
    const c2 = makeCommit('c2', ['c1']);
    const c1 = makeCommit('c1', []);
    const projected = projectLog([c3, c2, c1], [c3, c1]);

    expect(projected).toHaveLength(2);
    expect(projected[0]?.parents).toEqual(['c1']);
    expect(projected[0]?.dashedParents).toEqual(['c1']);

    const layout = layoutGraph(projected);
    expect(layout.rows[0]?.edges.some((e) => e.dashed)).toBe(true);
  });

  it('groups slash-delimited branches into collapsible folders', () => {
    const expanded = new Set(['local/feat']);
    const rows = buildBranchTree(
      ['main', 'feat/angular', 'feat/mcp', 'refactor/core'],
      'local',
      expanded,
    );

    expect(rows.map((r) => `${r.depth}:${r.isFolder ? 'dir' : 'ref'}:${r.label}`)).toEqual([
      '0:ref:main',
      '0:dir:feat',
      '1:ref:angular',
      '1:ref:mcp',
      '0:dir:refactor',
    ]);
  });

  it('builds a collapsible commit file tree with folder counts and file icons', () => {
    const rows = buildCommitFileTree(
      [
        { path: 'app/Config/PublicRoutes.php', status: 'M ' },
        { path: 'app/Domain/ApiKey.php', status: 'A ' },
        { path: 'README.md', status: 'M ' },
      ],
      new Set(),
    );

    expect(rows[0]).toMatchObject({
      label: 'app',
      isFolder: true,
      fileCount: 2,
      iconKind: 'folder-open',
    });
    expect(rows.find((r) => r.label === 'PublicRoutes.php')).toMatchObject({
      depth: 2,
      kind: 'M',
    });
    expect(rows.find((r) => r.label === 'README.md')).toMatchObject({
      depth: 0,
      iconKind: 'markdown',
    });

    const collapsed = buildCommitFileTree(
      [{ path: 'app/Config/PublicRoutes.php', status: 'M ' }],
      new Set(['app']),
    );
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.iconKind).toBe('folder');
  });

  it('classifies ref badges cleanly', () => {
    expect(refBadgeKind('HEAD -> main')).toBe('head');
    expect(refBadgeLabel('HEAD -> main')).toBe('main');
    expect(refBadgeKind('tag: v1.0.0')).toBe('tag');
    expect(refBadgeLabel('tag: v1.0.0')).toBe('v1.0.0');
    expect(refBadgeKind('origin/main')).toBe('remote');
    expect(refBadgeKind('develop')).toBe('branch');
  });
});
