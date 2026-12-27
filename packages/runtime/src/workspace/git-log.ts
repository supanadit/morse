import type { GitCommit, GitCommitFiles, GitFileStatus, GitLog } from '@morse/protocol';
import { BadRequestError } from '../errors.js';
import { ensureWorkspaceRoot, gitText, toPosixPath } from './workspace-files.js';
import { isCommitHash, isInsideWorkTree, isValidBranchName } from './git-exec.js';

const DEFAULT_LOG_MAX = 200;
const HARD_LOG_MAX = 500;
const LOG_FIELD = '\u001f';
const LOG_RECORD = '\u001e';
const LOG_PRETTY =
  ['%H', '%h', '%P', '%D', '%an', '%ae', '%aI', '%s', '%b'].join(LOG_FIELD) +
  LOG_RECORD;

export interface GitLogOptions {
  readonly max?: number;
  readonly skip?: number;
  readonly ref?: string;
}

/**
 * Read paginated git commit history for `cwd`. Supports `ref` (`HEAD`,
 * `'--all'`, or a validated branch/tag refname) and returns an accurate
 * `hasMore` flag by probing one extra commit.
 */
export async function getGitLog(
  cwd: string,
  options: GitLogOptions = {},
): Promise<GitLog> {
  const root = await ensureWorkspaceRoot(cwd);
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, commits: [], hasMore: false };
  }

  const max = clampLogMax(options.max);
  const skip = clampLogSkip(options.skip);
  const rawRef = options.ref?.trim();
  const isAll = rawRef === '--all';
  if (rawRef && !isAll && !isValidBranchName(rawRef)) {
    throw new BadRequestError('That is not a usable git ref.');
  }

  const logArgs = [
    'log',
    '--date-order',
    `--skip=${skip}`,
    `--max-count=${max + 1}`,
    `--pretty=format:${LOG_PRETTY}`,
    ...(isAll ? ['--all'] : ['--end-of-options', rawRef || 'HEAD']),
  ];

  const [repoRoot, branch, raw] = await Promise.all([
    gitText(['rev-parse', '--show-toplevel'], root),
    gitText(['rev-parse', '--abbrev-ref', 'HEAD'], root),
    gitText(logArgs, root),
  ]);

  const parsed = parseGitCommits(raw ?? '');
  const hasMore = parsed.length > max;
  return {
    isRepo: true,
    root: repoRoot?.trim() || root,
    ...(branch?.trim() ? { branch: branch.trim() } : {}),
    commits: hasMore ? parsed.slice(0, max) : parsed,
    hasMore,
  };
}

/**
 * Read the list of changed files and their status letters for a single commit
 * (`git show --name-status -z --find-renames --relative <hash>`).
 */
export async function getGitCommitFiles(
  cwd: string,
  requestedHash: string,
): Promise<GitCommitFiles> {
  const root = await ensureWorkspaceRoot(cwd);
  const hash = (requestedHash ?? '').trim();
  if (!isCommitHash(hash)) {
    throw new BadRequestError('Invalid commit hash.');
  }
  if (!(await isInsideWorkTree(root))) {
    return { isRepo: false, hash, files: [] };
  }
  const raw = await gitText(
    [
      'show',
      '--name-status',
      '--format=',
      '-z',
      '--find-renames',
      '--relative',
      hash,
    ],
    root,
  );
  return {
    isRepo: true,
    hash,
    files: parseNameStatus(raw ?? ''),
  };
}

function clampLogMax(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return DEFAULT_LOG_MAX;
  }
  return Math.max(1, Math.min(HARD_LOG_MAX, Math.floor(requested)));
}

function clampLogSkip(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return 0;
  }
  return Math.max(0, Math.floor(requested));
}

function parseGitCommits(raw: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of raw.split(LOG_RECORD)) {
    const cleaned = record.replace(/^\r?\n+/, '');
    if (cleaned.trim().length === 0) continue;
    const fields = cleaned.split(LOG_FIELD);
    const [
      hash,
      shortHash,
      parents,
      refs,
      author,
      authorEmail,
      date,
      subject,
      body,
    ] = fields;
    if (!hash || !shortHash || !date) continue;
    const trimmedBody = (body ?? '').trim();
    commits.push({
      hash,
      shortHash,
      parents: (parents ?? '').split(' ').filter((p) => p.length > 0),
      refs: (refs ?? '')
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r.length > 0),
      author: author ?? '',
      ...(authorEmail ? { authorEmail } : {}),
      date,
      subject: subject ?? '',
      ...(trimmedBody.length > 0 ? { body: trimmedBody } : {}),
    });
  }
  return commits;
}

function parseNameStatus(raw: string): GitFileStatus[] {
  const tokens = raw.split('\0');
  const files: GitFileStatus[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const letter = status[0] ?? '';
    const isRenameOrCopy = letter === 'R' || letter === 'C';
    const path = tokens[i + (isRenameOrCopy ? 2 : 1)];
    i += isRenameOrCopy ? 2 : 1;
    if (path) {
      files.push({ path: toPosixPath(path), status: `${letter} ` });
    }
  }
  return files;
}
