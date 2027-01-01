import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { WorkspaceChangeScope } from '@morse/protocol';
import type { ToolTraceEvent } from '../sessions/session-stream-handler.js';

export interface ClassifiedWorkspaceMutation {
  readonly scopes: readonly WorkspaceChangeScope[];
  readonly dirs: readonly string[];
  readonly paths: readonly string[];
}

const READ_ONLY_KINDS = new Set([
  'read',
  'search',
  'think',
  'fetch',
  'switch_mode',
]);

const READ_ONLY_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'ls',
  'grep',
  'grep_search',
  'glob',
  'find',
  'find_by_name',
  'search',
  'search_web',
  'read_url_content',
  'web_fetch',
  'websearch',
  'webfetch',
  'todo_read',
  'todo_write',
  'todowrite',
  'todoread',
  'task',
  'agent',
  'skill',
  'ask_question',
]);

const FS_CREATE_DELETE_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'delete',
  'delete_file',
  'remove',
  'rm',
  'move',
  'rename',
  'mv',
  'apply_patch',
  'patch',
]);

const FS_EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'multiedit',
  'str_replace',
  'str_replace_editor',
  'notebookedit',
  'filechange',
]);

const EXEC_TOOLS = new Set([
  'bash',
  'run',
  'shell',
  'execute',
  'run_command',
  'terminal',
  'commandexecution',
]);

const REDIRECTION_OR_TEE_RE = /(?:^|[^>&\d])>{1,2}\s*(?!\/dev\/null\b|\&\d)\S|\|\s*tee\b/;

const READ_ONLY_CMD_RE =
  /^(?:ls|dir|pwd|cat|head|tail|less|more|wc|stat|file|which|whereis|type|echo|printf|rg|grep|egrep|fgrep|ag|fd|find|tree|jq|diff|cmp|date|whoami|id|uname|env|printenv|true|false|node\s+(?:-v|--version)|npm\s+(?:test|run\s+(?:test|lint|check-types|typecheck))|pnpm\s+(?:test|run\s+(?:test|lint|check-types|typecheck))|git\s+(?:status|diff|log|show|rev-parse|ls-files|ls-tree|cat-file|describe|blame|shortlog|reflog|remote(?:\s+-v)?|config\s+--(?:get|list)))(?:\s|$)/i;

const READ_ONLY_GIT_BRANCH_RE =
  /^git\s+branch(?:\s+(?:--list|-l|-a|--all|-r|--remotes|--show-current|--contains|--merged|--no-merged|-v|-vv))*\s*$/i;

const GIT_HISTORY_RE =
  /\bgit\s+(?:-[^\s]+\s+)*(?:commit|checkout|switch|merge|rebase|cherry-pick|revert|reset|pull|push|tag|fetch|worktree\s+(?:add|remove|prune|move|lock|unlock)|branch\s+(?:-[dDmMcC]|--delete|--move|--copy)|stash\s+(?:pop|apply|drop|push|save))\b/i;

const GIT_HISTORY_FS_RE =
  /\bgit\s+(?:-[^\s]+\s+)*(?:checkout|switch|merge|rebase|cherry-pick|revert|reset\s+--hard|pull|worktree\s+(?:add|remove|move)|stash\s+(?:pop|apply|push|save))\b/i;

const GIT_INDEX_RE =
  /\bgit\s+(?:-[^\s]+\s+)*(?:add|restore|rm|mv|clean|apply|stage|unstage|am)\b/i;

const GIT_INDEX_FS_RE =
  /\bgit\s+(?:-[^\s]+\s+)*(?:restore|rm|mv|clean|apply|am)\b/i;

const SHELL_FS_MUTATION_RE =
  /(?:^|[;&|]\s*)(?:sudo\s+)?(?:rm|mv|cp|mkdir|rmdir|touch|ln|chmod|chown|truncate|install|tar|unzip|zip|patch|sed\s+-[a-zA-Z]*i)\b/i;

const MAX_EXTRACTED_PATHS = 64;

/**
 * Classifies a live tool-trace event into cheap workspace invalidation scopes.
 * Returns `undefined` for in-progress updates, read-only tools, and read-only
 * shell commands so the caller stays O(1) on streaming hot paths.
 */
export function classifyToolWorkspaceMutation(
  event: Pick<ToolTraceEvent, 'phase' | 'step' | 'rawPayload'>,
  sessionCwd: string,
): ClassifiedWorkspaceMutation | undefined {
  const status = event.step.status;
  if (status !== 'completed' && status !== 'failed') {
    return undefined;
  }

  const payload = asRecord(event.rawPayload);
  const rawKind = asLowerString(payload?.['kind']);
  if (rawKind && READ_ONLY_KINDS.has(rawKind)) {
    return undefined;
  }

  const rawName = asLowerString(payload?.['name']);
  const stepTitle = asLowerString(event.step.title);
  const payloadTitle = asLowerString(payload?.['title']);

  const isExec =
    rawKind === 'execute' ||
    rawKind === 'shell' ||
    rawKind === 'bash' ||
    (rawName !== undefined && EXEC_TOOLS.has(rawName)) ||
    (stepTitle !== undefined && EXEC_TOOLS.has(stepTitle)) ||
    (payloadTitle !== undefined && EXEC_TOOLS.has(payloadTitle));

  if (isExec) {
    const rawInput = resolveRawInput(payload, event.step.input);
    const command = extractCommand(rawInput, payload, event.step.preview);
    if (!command) {
      return status === 'completed'
        ? { scopes: ['git-status'], dirs: [], paths: [] }
        : undefined;
    }
    const scopes = classifyShellCommand(command);
    if (!scopes) {
      return undefined;
    }
    return { scopes, dirs: [], paths: [] };
  }

  // Non-shell mutators (write/edit/delete) only emit after succeeding.
  if (status !== 'completed') {
    return undefined;
  }

  const candidates = [rawName, stepTitle, payloadTitle].filter(
    (value): value is string => value !== undefined && value.length > 0,
  );
  if (candidates.some((name) => READ_ONLY_TOOLS.has(name))) {
    return undefined;
  }

  const isCreateOrDelete =
    rawKind === 'delete' ||
    rawKind === 'move' ||
    candidates.some((name) => FS_CREATE_DELETE_TOOLS.has(name));

  const isEdit =
    rawKind === 'edit' ||
    candidates.some((name) => FS_EDIT_TOOLS.has(name));

  const diffInfo = extractDiffSignals(payload, sessionCwd);
  if (!isCreateOrDelete && !isEdit && !diffInfo.hasDiff) {
    return undefined;
  }

  const scopes = new Set<WorkspaceChangeScope>(['git-status']);
  if (isCreateOrDelete || diffInfo.created) {
    scopes.add('fs');
  }

  const rawInput = resolveRawInput(payload, event.step.input);
  const paths = new Set<string>(diffInfo.paths);
  collectInputPaths(rawInput, sessionCwd, paths);

  const dirs = new Set<string>();
  for (const relPath of paths) {
    const parent = dirname(relPath);
    dirs.add(parent === '.' ? '' : parent);
  }

  return {
    scopes: [...scopes],
    dirs: [...dirs].slice(0, MAX_EXTRACTED_PATHS),
    paths: [...paths].slice(0, MAX_EXTRACTED_PATHS),
  };
}

function classifyShellCommand(
  command: string,
): WorkspaceChangeScope[] | undefined {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  const hasRedirect = REDIRECTION_OR_TEE_RE.test(trimmed);

  // Check git mutations first because they affect both status and graph.
  if (GIT_HISTORY_RE.test(trimmed)) {
    const scopes: WorkspaceChangeScope[] = ['git-status', 'git-history'];
    if (GIT_HISTORY_FS_RE.test(trimmed) || hasRedirect) {
      scopes.unshift('fs');
    }
    return scopes;
  }

  if (GIT_INDEX_RE.test(trimmed)) {
    const scopes: WorkspaceChangeScope[] = ['git-status'];
    if (GIT_INDEX_FS_RE.test(trimmed) || hasRedirect) {
      scopes.unshift('fs');
    }
    return scopes;
  }

  if (SHELL_FS_MUTATION_RE.test(trimmed) || hasRedirect) {
    return ['fs', 'git-status'];
  }

  // Only short-circuit as read-only when there is no shell chaining that
  // could hide a mutating command after a benign prefix.
  if (!/[;&|`\n]/.test(trimmed) && !/\$\(/.test(trimmed)) {
    if (READ_ONLY_CMD_RE.test(trimmed) || READ_ONLY_GIT_BRANCH_RE.test(trimmed)) {
      return undefined;
    }
  }

  // Unknown shell commands fall back conservatively to git-status only.
  return ['git-status'];
}

function resolveRawInput(
  payload: Record<string, unknown> | undefined,
  stepInput: string | undefined,
): unknown {
  if (payload && payload['rawInput'] !== undefined) {
    return payload['rawInput'];
  }
  if (!stepInput) {
    return undefined;
  }
  const trimmed = stepInput.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return trimmed;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

function extractCommand(
  rawInput: unknown,
  payload: Record<string, unknown> | undefined,
  preview: string | undefined,
): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  const inputObj = asRecord(rawInput);
  if (inputObj) {
    const cmd =
      asString(inputObj['command']) ??
      asString(inputObj['CommandLine']) ??
      asString(inputObj['cmd']);
    if (cmd) return cmd;
  }
  const payloadTitle = asString(payload?.['title']);
  if (payloadTitle && payloadTitle.includes(' ')) {
    return payloadTitle;
  }
  if (preview && preview.includes(' ')) {
    return preview;
  }
  return undefined;
}

function extractDiffSignals(
  payload: Record<string, unknown> | undefined,
  sessionCwd: string,
): { hasDiff: boolean; created: boolean; paths: string[] } {
  const content = payload?.['content'];
  if (!Array.isArray(content)) {
    return { hasDiff: false, created: false, paths: [] };
  }
  let hasDiff = false;
  let created = false;
  const paths: string[] = [];
  for (const item of content) {
    const obj = asRecord(item);
    if (!obj || obj['type'] !== 'diff') continue;
    hasDiff = true;
    if (obj['oldText'] === null || obj['oldText'] === undefined) {
      created = true;
    }
    const rawPath = asString(obj['path']);
    if (rawPath && paths.length < MAX_EXTRACTED_PATHS) {
      const rel = normalizeWorkspaceRelPath(sessionCwd, rawPath);
      if (rel !== undefined) {
        paths.push(rel);
      }
    }
  }
  return { hasDiff, created, paths };
}

function collectInputPaths(
  rawInput: unknown,
  sessionCwd: string,
  out: Set<string>,
): void {
  const obj = asRecord(rawInput);
  if (!obj || out.size >= MAX_EXTRACTED_PATHS) {
    return;
  }
  const directKeys = [
    'path',
    'file_path',
    'filePath',
    'TargetFile',
    'file',
    'old_path',
    'new_path',
    'destination',
    'source',
  ];
  for (const key of directKeys) {
    const value = asString(obj[key]);
    if (value) {
      addNormalizedPath(sessionCwd, value, out);
    }
  }
  for (const arrayKey of ['paths', 'files', 'changes']) {
    const list = obj[arrayKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (out.size >= MAX_EXTRACTED_PATHS) return;
      if (typeof item === 'string') {
        addNormalizedPath(sessionCwd, item, out);
      } else {
        const rec = asRecord(item);
        const nested = asString(rec?.['path']) ?? asString(rec?.['filePath']);
        if (nested) {
          addNormalizedPath(sessionCwd, nested, out);
        }
      }
    }
  }
}

function addNormalizedPath(
  sessionCwd: string,
  rawPath: string,
  out: Set<string>,
): void {
  if (out.size >= MAX_EXTRACTED_PATHS) return;
  const rel = normalizeWorkspaceRelPath(sessionCwd, rawPath);
  if (rel !== undefined) {
    out.add(rel);
  }
}

function normalizeWorkspaceRelPath(
  sessionCwd: string,
  rawPath: string,
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || !sessionCwd) {
    return undefined;
  }
  const root = resolve(sessionCwd);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return undefined;
  }
  return rel.split('\\').join('/');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asLowerString(value: unknown): string | undefined {
  const str = asString(value);
  return str ? str.toLowerCase() : undefined;
}
