import { relativePathWithinWorkspace } from '@features/workspace/services/workspace-tabs.service';

export const WORKSPACE_ITEM_MIME = 'application/x-morse-workspace-item';

export type WorkspaceDragKind = 'file' | 'dir';

export interface WorkspaceDragItem {
  readonly path: string;
  readonly kind: WorkspaceDragKind;
  readonly cwd?: string;
}

export function normalizeWorkspacePath(raw: string): string {
  return raw
    .trim()
    .split('\\')
    .join('/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

/**
 * Resolve a dragged item's path relative to the active workspace root.
 * When dragged from a nested git repo (`item.cwd` inside `workspaceCwd`),
 * prefixes the sub-repo's relative path so mentions and pins always match the
 * active session workspace.
 */
export function resolveWorkspaceRelativePath(
  item: WorkspaceDragItem,
  workspaceCwd: string | undefined,
): string {
  const clean = normalizeWorkspacePath(item.path);
  if (!clean || !item.cwd || !workspaceCwd) {
    return clean;
  }
  const normItemCwd = item.cwd.split('\\').join('/').replace(/\/+$/, '');
  const normWorkspace = workspaceCwd.split('\\').join('/').replace(/\/+$/, '');
  if (normItemCwd === normWorkspace) {
    return clean;
  }
  const joined = `${normItemCwd}/${clean}`;
  return relativePathWithinWorkspace(joined, workspaceCwd) ?? clean;
}

export function formatWorkspaceMention(
  item: WorkspaceDragItem,
  workspaceCwd?: string,
): string {
  const rel = resolveWorkspaceRelativePath(item, workspaceCwd);
  if (!rel) return '';
  return item.kind === 'dir' ? `@${rel}/` : `@${rel}`;
}

export function setWorkspaceDragData(
  dt: DataTransfer | null,
  item: WorkspaceDragItem,
): void {
  if (!dt) return;
  const cleanPath = normalizeWorkspacePath(item.path);
  if (!cleanPath) return;
  const payload: WorkspaceDragItem = {
    path: cleanPath,
    kind: item.kind,
    ...(item.cwd ? { cwd: item.cwd } : {}),
  };
  dt.effectAllowed = 'copy';
  dt.setData(WORKSPACE_ITEM_MIME, JSON.stringify(payload));
  dt.setData('text/plain', formatWorkspaceMention(payload));
}

export function hasWorkspaceDragItem(dt: DataTransfer | null): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes(WORKSPACE_ITEM_MIME);
}

export function readWorkspaceDragData(
  dt: DataTransfer | null,
): WorkspaceDragItem | null {
  if (!dt) return null;
  const raw = dt.getData(WORKSPACE_ITEM_MIME);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Record<string, unknown>;
    const path =
      typeof rec['path'] === 'string' ? normalizeWorkspacePath(rec['path']) : '';
    const kind = rec['kind'];
    if (!path || (kind !== 'file' && kind !== 'dir')) {
      return null;
    }
    const cwd =
      typeof rec['cwd'] === 'string' && rec['cwd'].trim().length > 0
        ? rec['cwd']
        : undefined;
    return cwd ? { path, kind, cwd } : { path, kind };
  } catch {
    return null;
  }
}
