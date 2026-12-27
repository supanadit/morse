/** Leading bytes checked for NUL to skip binary files. */
export const BINARY_SNIFF_BYTES = 8 * 1024;

/** Common dependency/build/cache directories skipped during workspace scans. */
export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.angular',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

/** Extended skip set for nested git repository discovery. */
export const REPO_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...DEFAULT_SKIP_DIRS,
  'target',
  'vendor',
  '.idea',
  '.vscode',
]);

/**
 * Returns `true` when the leading slice of `buffer` contains a NUL byte,
 * indicating binary content rather than UTF-8 text.
 */
export function isBinaryBuffer(
  buffer: Uint8Array,
  bytesRead = buffer.length,
): boolean {
  const limit = Math.min(bytesRead, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}
