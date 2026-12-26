/**
 * Normalizes a workspace / project directory path for consistent display.
 * Collapses Windows URI-style leading slashes (`/F:/foo`), forward slashes,
 * trailing slashes, and lowercase drive letters (`f:\foo`) into `F:\foo`
 * while leaving POSIX paths (`/home/user/foo`) untouched.
 */
export function normalizeDisplayCwd(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';

  // Strip URI-style leading slash before a Windows drive letter (`/F:/...` -> `F:/...`)
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');

  if (/^[a-zA-Z]:(?:[\\/]|$)/.test(value)) {
    const drive = value[0]!.toUpperCase();
    const rest = value.slice(2).replace(/\//g, '\\').replace(/\\+$/, '');
    return rest ? `${drive}:${rest}` : `${drive}:\\`;
  }

  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

/**
 * Produces a canonical comparison/grouping key for a directory path so that
 * `/F:/Personal/NodeJS/morse`, `f:\Personal\NodeJS\morse`, and
 * `F:\Personal\NodeJS\morse\` all map to the same key.
 */
export function canonicalCwdKey(cwd: string | undefined): string {
  if (!cwd) return '';
  let value = cwd.trim();
  if (!value) return '';

  // Strip URI-style leading slash before a Windows drive letter (`/F:/...` -> `F:/...`)
  value = value.replace(/^\/+([a-zA-Z]:(?:[\\/]|$))/, '$1');
  value = value.replace(/\\/g, '/');

  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }

  return /^[a-zA-Z]:/.test(value) ? value.toLowerCase() : value;
}

/**
 * Extracts the folder basename from either Windows or POSIX paths.
 */
export function projectBaseName(cwd: string): string {
  const display = normalizeDisplayCwd(cwd);
  const parts = display.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.at(-1) ?? display;
}
