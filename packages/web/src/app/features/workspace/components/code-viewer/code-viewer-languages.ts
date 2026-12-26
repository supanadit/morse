import { LanguageSupport, StreamLanguage } from '@codemirror/language';
import { virtualPathForFence } from '@features/workspace/utils/code-block-languages';
import { fileBaseName, fileExtension } from '@shared/utils/file-tree';

export type GrammarLoader = () => Promise<LanguageSupport | null>;

type StreamMode = Parameters<typeof StreamLanguage.define>[0];

function stream(load: () => Promise<StreamMode>): GrammarLoader {
  return () => load().then((mode) => new LanguageSupport(StreamLanguage.define(mode)));
}

const typescript: GrammarLoader = () =>
  import('@codemirror/lang-javascript').then((m) =>
    m.javascript({ typescript: true, jsx: true }),
  );
const json: GrammarLoader = () => import('@codemirror/lang-json').then((m) => m.json());
const html: GrammarLoader = () => import('@codemirror/lang-html').then((m) => m.html());
const css: GrammarLoader = () => import('@codemirror/lang-css').then((m) => m.css());
const markdown: GrammarLoader = () =>
  import('@codemirror/lang-markdown').then((m) => m.markdown());
const python: GrammarLoader = () =>
  import('@codemirror/lang-python').then((m) => m.python());
const rust: GrammarLoader = () => import('@codemirror/lang-rust').then((m) => m.rust());
const go: GrammarLoader = () => import('@codemirror/lang-go').then((m) => m.go());
const java: GrammarLoader = () => import('@codemirror/lang-java').then((m) => m.java());
const sql: GrammarLoader = () => import('@codemirror/lang-sql').then((m) => m.sql());
const yaml: GrammarLoader = () => import('@codemirror/lang-yaml').then((m) => m.yaml());
const xml: GrammarLoader = () => import('@codemirror/lang-xml').then((m) => m.xml());
const php: GrammarLoader = () => import('@codemirror/lang-php').then((m) => m.php());
const cpp: GrammarLoader = () => import('@codemirror/lang-cpp').then((m) => m.cpp());

const dart = stream(() => import('@codemirror/legacy-modes/mode/clike').then((m) => m.dart));
const csharp = stream(() =>
  import('@codemirror/legacy-modes/mode/clike').then((m) => m.csharp),
);
const ruby = stream(() => import('@codemirror/legacy-modes/mode/ruby').then((m) => m.ruby));
const swift = stream(() =>
  import('@codemirror/legacy-modes/mode/swift').then((m) => m.swift),
);
const shell = stream(() =>
  import('@codemirror/legacy-modes/mode/shell').then((m) => m.shell),
);
const toml = stream(() => import('@codemirror/legacy-modes/mode/toml').then((m) => m.toml));
const lua = stream(() => import('@codemirror/legacy-modes/mode/lua').then((m) => m.lua));
const dockerfile = stream(() =>
  import('@codemirror/legacy-modes/mode/dockerfile').then((m) => m.dockerFile),
);

/** Declarative grammar table — add a new extension or filename in one line. */
const BY_EXTENSION: Readonly<Record<string, GrammarLoader>> = {
  ts: typescript,
  mts: typescript,
  cts: typescript,
  tsx: typescript,
  js: typescript,
  mjs: typescript,
  cjs: typescript,
  jsx: typescript,
  json,
  jsonc: json,
  html,
  htm: html,
  vue: html,
  svelte: html,
  css,
  scss: css,
  sass: css,
  less: css,
  md: markdown,
  mdx: markdown,
  py: python,
  rs: rust,
  go,
  java,
  kt: java,
  kts: java,
  sql,
  yaml,
  yml: yaml,
  xml,
  svg: xml,
  plist: xml,
  php,
  php3: php,
  php4: php,
  php5: php,
  phtml: php,
  c: cpp,
  h: cpp,
  cc: cpp,
  cpp,
  cxx: cpp,
  hpp: cpp,
  hxx: cpp,
  hh: cpp,
  cs: csharp,
  dart,
  rb: ruby,
  rake: ruby,
  gemspec: ruby,
  swift,
  sh: shell,
  bash: shell,
  zsh: shell,
  env: shell,
  toml,
  lua,
  dockerfile,
};

const BY_FILENAME: Readonly<Record<string, GrammarLoader>> = {
  dockerfile,
  '.env': shell,
  '.env.example': shell,
  '.env.local': shell,
};

export function grammarForPath(path: string): GrammarLoader | undefined {
  const name = fileBaseName(path).toLowerCase();
  if (BY_FILENAME[name]) {
    return BY_FILENAME[name];
  }
  return BY_EXTENSION[fileExtension(path)];
}

/** Lazy-loads the CodeMirror grammar for `path`, returning `null` if unknown. */
export async function loadLanguage(
  path: string,
): Promise<LanguageSupport | null> {
  const loader = grammarForPath(path);
  if (!loader) {
    return null;
  }
  return loader();
}

/** Lazy-loads the CodeMirror grammar for a Markdown fence language tag. */
export async function loadLanguageByFence(
  fenceLanguage: string,
): Promise<LanguageSupport | null> {
  return loadLanguage(virtualPathForFence(fenceLanguage));
}
