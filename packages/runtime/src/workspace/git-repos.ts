import { readdir } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import type { GitRepoInfo, GitRepos } from '@morse/protocol';
import { REPO_SCAN_SKIP_DIRS } from './workspace-common.js';
import {
  ensureWorkspaceRoot,
  gitText,
  resolveWithin,
  toPosixPath,
} from './workspace-files.js';
import { mapBounded } from './git-exec.js';

const REPO_SCAN_MAX_DEPTH = 3;
const REPO_PROBE_CONCURRENCY = 16;

/**
 * Discover git repositories inside `cwd`: `cwd`'s own repository (if any) plus
 * any nested repositories up to depth 3. Prunes traversal at `.git` markers and
 * probes branch + uncommitted change counts with bounded concurrency.
 */
export async function getGitRepos(cwd: string): Promise<GitRepos> {
  const root = await ensureWorkspaceRoot(cwd);
  const seen = new Set<string>();
  const found: Array<{ path: string; root: string; current: boolean }> = [];

  const own = await gitText(['rev-parse', '--show-toplevel'], root);
  const ownRoot = own?.trim();
  if (ownRoot) {
    seen.add(ownRoot);
    found.push({ path: '', root: ownRoot, current: true });
  }

  const nested: string[] = [];
  await scanNestedRepos(root, root, 0, nested);
  nested.sort((a, b) => a.localeCompare(b));

  for (const relPath of nested) {
    const abs = resolveWithin(root, relPath);
    if (seen.has(abs)) continue;
    seen.add(abs);
    found.push({ path: toPosixPath(relPath), root: abs, current: false });
  }

  const meta = await mapBounded(found, REPO_PROBE_CONCURRENCY, async (entry) => {
    const [branchRaw, statusRaw] = await Promise.all([
      gitText(['rev-parse', '--abbrev-ref', 'HEAD'], entry.root),
      gitText(
        ['status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty'],
        entry.root,
      ),
    ]);
    const branch = branchRaw?.trim() || undefined;
    const changedCount = statusRaw
      ? statusRaw.split('\n').filter((line) => line.length >= 3).length
      : 0;
    return { branch, changedCount };
  });

  const repos: GitRepoInfo[] = found.map((entry, idx) => ({
    path: entry.path,
    root: entry.root,
    name: basename(entry.root) || basename(root),
    current: entry.current,
    ...(meta[idx]?.branch ? { branch: meta[idx]!.branch } : {}),
    changedCount: meta[idx]?.changedCount ?? 0,
  }));

  return { isRepo: repos.length > 0, repos };
}

async function scanNestedRepos(
  workspaceRoot: string,
  dir: string,
  depth: number,
  out: string[],
): Promise<void> {
  if (depth >= REPO_SCAN_MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  if (depth > 0 && entries.some((entry) => entry.name === '.git')) {
    out.push(toPosixPath(relative(workspaceRoot, dir)));
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (REPO_SCAN_SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    await scanNestedRepos(
      workspaceRoot,
      join(dir, entry.name),
      depth + 1,
      out,
    );
  }
}
