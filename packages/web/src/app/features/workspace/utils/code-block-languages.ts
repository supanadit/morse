export interface CodeBlockLanguageOption {
  readonly id: string;
  readonly label: string;
  readonly ext: string;
}

/** Supported language choices for the Code Block Editor picker. */
export const CODE_BLOCK_LANGUAGES: readonly CodeBlockLanguageOption[] = [
  { id: '', label: 'Plain text', ext: 'txt' },
  { id: 'ts', label: 'TypeScript', ext: 'ts' },
  { id: 'tsx', label: 'TSX', ext: 'tsx' },
  { id: 'js', label: 'JavaScript', ext: 'js' },
  { id: 'jsx', label: 'JSX', ext: 'jsx' },
  { id: 'json', label: 'JSON', ext: 'json' },
  { id: 'html', label: 'HTML', ext: 'html' },
  { id: 'css', label: 'CSS', ext: 'css' },
  { id: 'scss', label: 'SCSS', ext: 'scss' },
  { id: 'md', label: 'Markdown', ext: 'md' },
  { id: 'py', label: 'Python', ext: 'py' },
  { id: 'go', label: 'Go', ext: 'go' },
  { id: 'rs', label: 'Rust', ext: 'rs' },
  { id: 'java', label: 'Java', ext: 'java' },
  { id: 'kt', label: 'Kotlin', ext: 'kt' },
  { id: 'sql', label: 'SQL', ext: 'sql' },
  { id: 'yaml', label: 'YAML', ext: 'yaml' },
  { id: 'xml', label: 'XML', ext: 'xml' },
  { id: 'php', label: 'PHP', ext: 'php' },
  { id: 'cpp', label: 'C / C++', ext: 'cpp' },
  { id: 'cs', label: 'C#', ext: 'cs' },
  { id: 'dart', label: 'Dart', ext: 'dart' },
  { id: 'rb', label: 'Ruby', ext: 'rb' },
  { id: 'swift', label: 'Swift', ext: 'swift' },
  { id: 'sh', label: 'Shell / Bash', ext: 'sh' },
  { id: 'toml', label: 'TOML', ext: 'toml' },
  { id: 'lua', label: 'Lua', ext: 'lua' },
  { id: 'dockerfile', label: 'Dockerfile', ext: 'dockerfile' },
];

const FENCE_ALIASES: Readonly<Record<string, string>> = {
  typescript: 'ts',
  javascript: 'js',
  node: 'js',
  jsonc: 'json',
  json5: 'json',
  htm: 'html',
  markdown: 'md',
  mdx: 'md',
  python: 'py',
  python3: 'py',
  golang: 'go',
  rust: 'rs',
  kotlin: 'kt',
  yml: 'yaml',
  'c++': 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  c: 'cpp',
  csharp: 'cs',
  'c#': 'cs',
  ruby: 'rb',
  bash: 'sh',
  zsh: 'sh',
  shell: 'sh',
  console: 'sh',
  docker: 'dockerfile',
  text: '',
  txt: '',
  plain: '',
  plaintext: '',
};

/** Normalizes a Markdown fence language tag to its canonical extension/key. */
export function normalizeFenceLanguage(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return '';
  return FENCE_ALIASES[clean] ?? clean;
}

/**
 * Returns a virtual filename (e.g. `snippet.ts` or `Dockerfile`) so existing
 * file-icon and grammar-lookup helpers work seamlessly for fence tags.
 */
export function virtualPathForFence(rawLanguage: string): string {
  const normalized = normalizeFenceLanguage(rawLanguage);
  if (!normalized) return 'snippet.txt';
  if (normalized === 'dockerfile') return 'Dockerfile';
  return `snippet.${normalized}`;
}

/** Human-readable short display label for a fence language chip. */
export function fenceLanguageLabel(rawLanguage: string): string {
  const clean = rawLanguage.trim();
  if (!clean) return 'code';
  return clean;
}
