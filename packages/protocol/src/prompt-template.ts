export type PromptTemplateSource = 'morse' | 'pi' | 'opencode';
export type PromptTemplateScope = 'global' | 'project';
export type PromptTemplateArgInputType = 'text' | 'textarea' | 'code';

export interface PromptTemplateArg {
  /** Placeholder identifier referenced in `body` as `{{name}}`. */
  name: string;
  /** Human-readable label shown in the argument modal. */
  label: string;
  /** Optional helper text shown below the input. */
  description?: string;
  /** Fallback value used when the argument is omitted or left empty. */
  defaultValue?: string;
  /** Whether the user must enter a non-empty value before sending. */
  required: boolean;
  /** Optional input placeholder text. */
  placeholder?: string;
  /** Accepts all remaining inline arguments (or multi-line input in the modal). */
  variadic?: boolean;
  /** Preferred input control in the argument fill modal. */
  inputType?: PromptTemplateArgInputType;
  /** Optional syntax highlighting language when `inputType === 'code'`. */
  codeLanguage?: string;
  /** 1-based position for inline shell-style slash arguments (e.g. `/cmd a b`). */
  position?: number;
  /** Optional cap on how many inline tokens a variadic slice captures (`${@:N:L}`). */
  sliceLength?: number;
}

export interface PromptTemplate {
  /** Stable identifier scoped by origin/scope/name (e.g. `global:review`). */
  id: string;
  /** Slash command name without leading `/` (may contain `/` for nested commands). */
  name: string;
  /** Short description shown in `/` autocomplete and the template manager. */
  description?: string;
  /** Hint shown next to the command name in autocomplete (e.g. `<target> [focus]`). */
  argumentHint?: string;
  /** Ordered, normalized argument definitions driving both modal GUI and inline parsing. */
  args: PromptTemplateArg[];
  /** Normalized template body using canonical `{{name}}` placeholders. */
  body: string;
  /** Original syntax format this template was parsed/normalized from. */
  source: PromptTemplateSource;
  /** Storage scope (`global` in `~/.morse/prompts`, `project` in `<cwd>/.morse/prompts`). */
  scope: PromptTemplateScope;
  /** Original file path on disk, if backed by a file. */
  filePath?: string;
  /** Whether Morse can edit or delete this template directly. */
  editable: boolean;
  /** Last modified timestamp as ISO-8601 string. */
  updatedAt?: string;
}

export interface SavePromptTemplateRequest {
  name: string;
  /** Previous name when renaming an existing template in the same scope. */
  previousName?: string;
  scope: PromptTemplateScope;
  /** Workspace directory used when `scope === 'project'`. */
  cwd?: string;
  description?: string;
  argumentHint?: string;
  args: PromptTemplateArg[];
  body: string;
  source?: PromptTemplateSource;
}

export interface DeletePromptTemplateRequest {
  name: string;
  scope: PromptTemplateScope;
  cwd?: string;
}

export interface ParsePromptTemplateRequest {
  raw: string;
  name?: string;
  source?: PromptTemplateSource | 'auto';
  scope?: PromptTemplateScope;
}

export interface DiscoveredPromptTemplate {
  /** Stable identifier (e.g. `pi:global:commit-msg`). */
  id: string;
  /** Command name without leading `/` (may contain `/` for nesting). */
  name: string;
  /** Origin engine format. */
  source: Exclude<PromptTemplateSource, 'morse'>;
  /** Storage scope where the file was discovered. */
  scope: PromptTemplateScope;
  /** Description parsed from frontmatter (or first non-empty line). */
  description?: string;
  /** Raw argument hint parsed from frontmatter. */
  argumentHint?: string;
  /** Absolute file path on disk. */
  filePath: string;
  /** Original raw Markdown content ready for preview and normalization. */
  raw: string;
}

export const PROMPT_TEMPLATE_PLACEHOLDER_RE =
  /\{\{\s*([A-Za-z0-9_-]+)(?:(\?)|:([^}]*))?\s*\}\}/g;

const PROMPT_NAME_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function normalizePromptTemplateName(raw: string): string {
  return raw.trim().replace(/^\/+/, '').replace(/\\/g, '/').replace(/\/+/g, '/');
}

export function isValidPromptTemplateName(raw: string): boolean {
  const normalized = normalizePromptTemplateName(raw);
  if (!normalized || normalized.endsWith('/')) return false;
  const segments = normalized.split('/');
  return segments.every(
    (seg) => seg !== '.' && seg !== '..' && PROMPT_NAME_SEGMENT_RE.test(seg),
  );
}

/**
 * Splits shell-style command arguments supporting single/double quotes and
 * backslash escapes (matching Pi's `/cmd arg1 "arg two"` semantics).
 */
export function splitShellArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? '';
    if (ch === '\\' && quote !== "'" && i + 1 < raw.length) {
      tokenStarted = true;
      current += raw[i + 1] ?? '';
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    tokenStarted = true;
    current += ch;
  }

  if (tokenStarted) {
    args.push(current);
  }
  return args;
}

/**
 * Builds a concise autocomplete hint like `<target> [focus] [extra...]` from
 * normalized argument definitions.
 */
export function deriveArgumentHint(
  args: readonly PromptTemplateArg[],
): string | undefined {
  if (args.length === 0) return undefined;
  return args
    .map((arg) => {
      const base = arg.label.trim() || arg.name;
      const suffix = arg.variadic ? '...' : '';
      return arg.required ? `<${base}${suffix}>` : `[${base}${suffix}]`;
    })
    .join(' ');
}

/**
 * Maps inline slash-command argument text into a dictionary keyed by
 * `arg.name` to pre-fill the argument fill modal.
 */
export function mapInlineArgsToValues(
  template: Pick<PromptTemplate, 'args'>,
  rawArgs: string | undefined,
): Record<string, string> {
  const values: Record<string, string> = {};
  if (!rawArgs || !rawArgs.trim() || template.args.length === 0) {
    return values;
  }

  const tokens = splitShellArgs(rawArgs);
  if (tokens.length === 0) {
    return values;
  }

  let cursor = 0;
  for (let i = 0; i < template.args.length; i++) {
    const arg = template.args[i];
    if (!arg) continue;
    const startIdx =
      arg.position !== undefined && arg.position >= 1
        ? arg.position - 1
        : cursor;

    if (arg.variadic) {
      if (arg.sliceLength !== undefined && arg.sliceLength >= 0) {
        const sliced = tokens.slice(startIdx, startIdx + arg.sliceLength);
        if (sliced.length > 0) {
          values[arg.name] = sliced.join(' ');
        }
        cursor = Math.max(cursor, startIdx + arg.sliceLength);
      } else {
        const rest = tokens.slice(startIdx);
        if (rest.length > 0) {
          values[arg.name] = rest.join(' ');
        }
        cursor = tokens.length;
      }
      continue;
    }

    const token = tokens[startIdx];
    if (token !== undefined) {
      values[arg.name] = token;
    }
    cursor = Math.max(cursor, startIdx + 1);
  }

  return values;
}

/**
 * Renders a normalized prompt template by substituting `{{name}}` placeholders
 * with user-provided values, falling back to `defaultValue` whenever a value
 * is missing or blank.
 */
export function renderPromptTemplate(
  template: Pick<PromptTemplate, 'body' | 'args'>,
  values: Readonly<Record<string, string>>,
): string {
  const byName = new Map(template.args.map((arg) => [arg.name, arg]));
  return template.body.replace(
    PROMPT_TEMPLATE_PLACEHOLDER_RE,
    (_match, name: string, _optional?: string, inlineDefault?: string) => {
      const provided = values[name];
      if (provided !== undefined && provided.trim().length > 0) {
        return provided;
      }
      const arg = byName.get(name);
      if (arg?.defaultValue !== undefined) {
        return arg.defaultValue;
      }
      if (inlineDefault !== undefined) {
        return inlineDefault;
      }
      return '';
    },
  );
}

/**
 * Returns required arguments that currently lack a non-empty value.
 */
export function findMissingRequiredArgs(
  template: Pick<PromptTemplate, 'args'>,
  values: Readonly<Record<string, string>>,
): PromptTemplateArg[] {
  return template.args.filter((arg) => {
    if (!arg.required) return false;
    const provided = values[arg.name];
    return provided === undefined || provided.trim().length === 0;
  });
}
