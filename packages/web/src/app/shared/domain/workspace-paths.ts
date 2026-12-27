export const FILE_TAB_PREFIX = 'file:';
export const MENTION_TAB_PREFIX = 'mention:';

export function isFileTabId(id: string | null | undefined): boolean {
  return (
    typeof id === 'string' &&
    (id.startsWith(FILE_TAB_PREFIX) || id.startsWith(MENTION_TAB_PREFIX))
  );
}

export function isMentionTabId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(MENTION_TAB_PREFIX);
}

export function makeFileTabId(
  cwd: string,
  path: string,
  sessionId?: string,
): string {
  if (sessionId) {
    return `${MENTION_TAB_PREFIX}${sessionId}:${path}`;
  }
  return `${FILE_TAB_PREFIX}${cwd}::${path}`;
}

/**
 * Returns the set of basenames appearing more than once across `tabs` so chips
 * only spend a second line on the directory path when disambiguation helps.
 */
export function duplicateBasenames(
  tabs: readonly { title: string }[],
): Set<string> {
  const counts = new Map<string, number>();
  for (const tab of tabs) {
    const key = tab.title.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dupes = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) dupes.add(key);
  }
  return dupes;
}

export function normalizeRelativePath(raw: string): string {
  return raw
    .trim()
    .split('\\')
    .join('/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Resolve a `file://` URI path against the active workspace root, returning
 * the project-relative path when it lives inside `cwd`, or `undefined`.
 */
export function relativePathWithinWorkspace(
  absoluteFilePath: string,
  workspaceCwd: string | undefined,
): string | undefined {
  if (!workspaceCwd) return undefined;
  const normFile = absoluteFilePath
    .split('\\')
    .join('/')
    .replace(/^\/+([a-zA-Z]:\/)/, '$1');
  const normRoot = workspaceCwd
    .split('\\')
    .join('/')
    .replace(/^\/+([a-zA-Z]:\/)/, '$1')
    .replace(/\/+$/, '');
  const isWindows = /^[a-zA-Z]:\//.test(normRoot);
  const cmpFile = isWindows ? normFile.toLowerCase() : normFile;
  const cmpRoot = isWindows ? normRoot.toLowerCase() : normRoot;
  if (!cmpFile.startsWith(`${cmpRoot}/`)) {
    return undefined;
  }
  return normFile.slice(normRoot.length + 1);
}
