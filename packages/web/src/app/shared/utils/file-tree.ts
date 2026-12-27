/**
 * Pure file-tree, search-ranking, language-label, and size-formatting helpers.
 */

export interface FileMatch {
  readonly path: string;
  readonly name: string;
  readonly dir: string;
}

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  xml: 'xml',
  svg: 'xml',
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jpe: 'jpeg',
  jfif: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  ico: 'ico',
  cur: 'ico',
  bmp: 'bmp',
  avif: 'avif',
  php: 'php',
  phtml: 'php',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  dart: 'dart',
  rb: 'ruby',
  swift: 'swift',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  toml: 'toml',
  lua: 'lua',
  diff: 'diff',
  patch: 'diff',
};

const LANGUAGE_BY_NAME: Readonly<Record<string, string>> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  '.env': 'shell',
};

export function fileBaseName(path: string): string {
  const normalized = path.split('\\').join('/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function fileDirName(path: string): string {
  const normalized = path.split('\\').join('/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(0, idx) : '';
}

export function fileExtension(path: string): string {
  const name = fileBaseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Browser-renderable image file extensions (lowercase, without leading dot). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'jpe',
  'jfif',
  'gif',
  'webp',
  'svg',
  'ico',
  'cur',
  'bmp',
  'avif',
]);

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(path));
}

export function isSvgPath(path: string): boolean {
  return fileExtension(path) === 'svg';
}

export function languageLabelForPath(path: string): string {
  const name = fileBaseName(path).toLowerCase();
  if (LANGUAGE_BY_NAME[name]) {
    return LANGUAGE_BY_NAME[name]!;
  }
  const ext = fileExtension(path);
  return LANGUAGE_BY_EXT[ext] ?? 'text';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export type FileIconKind =
  | 'folder'
  | 'folder-open'
  | 'ts'
  | 'js'
  | 'json'
  | 'html'
  | 'css'
  | 'markdown'
  | 'pdf'
  | 'image'
  | 'shell'
  | 'yaml'
  | 'sql'
  | 'lock'
  | 'git'
  | 'docker'
  | 'archive'
  | 'code'
  | 'file';

const LOCK_FILENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'go.sum',
  'composer.lock',
  'gemfile.lock',
  'poetry.lock',
]);

const GIT_FILENAMES = new Set([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.gitkeep',
]);

export function fileIconKind(
  path: string,
  isDir = false,
  expanded = false,
): FileIconKind {
  if (isDir) {
    return expanded ? 'folder-open' : 'folder';
  }
  const name = fileBaseName(path).toLowerCase();
  if (LOCK_FILENAMES.has(name) || name.endsWith('.lock')) {
    return 'lock';
  }
  if (GIT_FILENAMES.has(name)) {
    return 'git';
  }
  if (
    name === 'dockerfile' ||
    name.startsWith('dockerfile.') ||
    name === '.dockerignore' ||
    name.startsWith('docker-compose')
  ) {
    return 'docker';
  }
  if (name === '.env' || name.startsWith('.env.')) {
    return 'yaml';
  }

  const ext = fileExtension(path);
  if (['ts', 'mts', 'cts', 'tsx'].includes(ext)) return 'ts';
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) return 'js';
  if (['json', 'jsonc', 'json5'].includes(ext)) return 'json';
  if (['html', 'htm', 'xml', 'vue', 'svelte', 'astro'].includes(ext)) {
    return 'html';
  }
  if (['css', 'scss', 'sass', 'less', 'styl'].includes(ext)) return 'css';
  if (['md', 'mdx', 'markdown', 'rst', 'txt'].includes(ext)) return 'markdown';
  if (ext === 'pdf') return 'pdf';
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  if (['sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd'].includes(ext)) {
    return 'shell';
  }
  if (
    ['yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env'].includes(
      ext,
    )
  ) {
    return 'yaml';
  }
  if (['sql', 'sqlite', 'sqlite3', 'db'].includes(ext)) return 'sql';
  if (['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar'].includes(ext)) {
    return 'archive';
  }
  if (
    [
      'py',
      'go',
      'rs',
      'java',
      'kt',
      'kts',
      'php',
      'phtml',
      'rb',
      'c',
      'h',
      'cc',
      'cpp',
      'hpp',
      'cs',
      'dart',
      'swift',
      'lua',
      'ex',
      'exs',
      'zig',
      'scala',
      'r',
    ].includes(ext)
  ) {
    return 'code';
  }
  return 'file';
}

/**
 * Rank workspace file paths for quick-open / explorer filtering.
 * Prioritizes exact basename prefix, basename match, then path substring.
 */
export function rankFiles(
  files: readonly string[],
  rawQuery: string,
  limit = 60,
): FileMatch[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return files.slice(0, limit).map(toFileMatch);
  }
  const scored: Array<{ score: number; match: FileMatch }> = [];
  for (const path of files) {
    const lowerPath = path.toLowerCase();
    const name = fileBaseName(path);
    const lowerName = name.toLowerCase();
    let score = -1;
    if (lowerName === query) score = 0;
    else if (lowerName.startsWith(query)) score = 1;
    else if (lowerName.includes(query)) score = 2;
    else if (lowerPath.includes(query)) score = 3;
    else if (fuzzyMatch(query, lowerPath)) score = 4;

    if (score >= 0) {
      scored.push({
        score,
        match: { path, name, dir: fileDirName(path) },
      });
    }
  }
  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.match.name.length - b.match.name.length ||
      a.match.path.localeCompare(b.match.path),
  );
  return scored.slice(0, limit).map((item) => item.match);
}

function toFileMatch(path: string): FileMatch {
  return { path, name: fileBaseName(path), dir: fileDirName(path) };
}

function fuzzyMatch(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}
