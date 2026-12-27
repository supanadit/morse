import {
  deriveArgumentHint,
  normalizePromptTemplateName,
  type PromptTemplate,
  type PromptTemplateArg,
  type PromptTemplateScope,
  type PromptTemplateSource,
} from '@morse/protocol';

export interface ParsedFrontmatter {
  description?: string;
  argumentHint?: string;
  source?: PromptTemplateSource;
  args: PromptTemplateArg[];
  body: string;
}

export interface NormalizePromptTemplateOptions {
  name?: string;
  source?: PromptTemplateSource | 'auto';
  scope?: PromptTemplateScope;
  filePath?: string;
  editable?: boolean;
  updatedAt?: string;
}

interface HintToken {
  label: string;
  required: boolean;
  variadic: boolean;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const HINT_TOKEN_RE = /<([^>]+)>|\[([^\]]+)\]/g;
const PI_PLACEHOLDER_RE =
  /\$\{@(?:(:(\d+)(?::(\d+))?)?(?::-([^}]*))?)\}|\$\{ARGUMENTS(?::-([^}]*))?\}|\$\{(\d+)(?::-([^}]*))?\}|\$(ARGUMENTS|@|\d+)/g;
const MORSE_PLACEHOLDER_RE =
  /\{\{\s*([A-Za-z0-9_-]+)(?:(\?)|:([^}]*))?\s*\}\}/g;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function quoteYamlScalar(value: string): string {
  if (value === '') return '""';
  const needsQuotes =
    /^[\s"'[\]{}&*!|>%@`?:-]|[\s:]$|[:#]|\n|\r|\t|^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(
      value,
    );
  if (!needsQuotes) return value;
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`;
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  return undefined;
}

function parseIntOptional(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(num) ? num : undefined;
}

function parseSource(raw: string | undefined): PromptTemplateSource | undefined {
  if (raw === 'morse' || raw === 'pi' || raw === 'opencode') return raw;
  return undefined;
}

function applyArgField(
  target: Partial<PromptTemplateArg>,
  key: string,
  rawValue: string,
): void {
  const val = unquoteYamlScalar(rawValue);
  switch (key) {
    case 'name':
      target.name = val;
      break;
    case 'label':
      target.label = val;
      break;
    case 'description':
      if (val) target.description = val;
      break;
    case 'default':
    case 'defaultValue':
      target.defaultValue = val;
      break;
    case 'placeholder':
      if (val) target.placeholder = val;
      break;
    case 'required': {
      const parsed = parseBool(val);
      if (parsed !== undefined) target.required = parsed;
      break;
    }
    case 'variadic': {
      const parsed = parseBool(val);
      if (parsed !== undefined) target.variadic = parsed;
      break;
    }
    case 'inputType': {
      if (val === 'text' || val === 'textarea' || val === 'code') {
        target.inputType = val;
      }
      break;
    }
    case 'codeLanguage': {
      if (val) target.codeLanguage = val;
      break;
    }
    case 'position': {
      const parsed = parseIntOptional(val);
      if (parsed !== undefined && parsed >= 1) target.position = parsed;
      break;
    }
    case 'sliceLength': {
      const parsed = parseIntOptional(val);
      if (parsed !== undefined && parsed >= 0) target.sliceLength = parsed;
      break;
    }
  }
}

function finalizePartialArg(
  raw: Partial<PromptTemplateArg>,
  index: number,
): PromptTemplateArg | null {
  const name = raw.name?.trim();
  if (!name) return null;
  const defaultValue = raw.defaultValue;
  const required =
    raw.required !== undefined ? raw.required : defaultValue === undefined;
  return {
    name,
    label: raw.label?.trim() || humanizeArgName(name),
    ...(raw.description ? { description: raw.description } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    required,
    ...(raw.placeholder ? { placeholder: raw.placeholder } : {}),
    ...(raw.variadic ? { variadic: true } : {}),
    ...(raw.inputType ? { inputType: raw.inputType } : {}),
    ...(raw.codeLanguage ? { codeLanguage: raw.codeLanguage } : {}),
    position: raw.position ?? index + 1,
    ...(raw.sliceLength !== undefined ? { sliceLength: raw.sliceLength } : {}),
  };
}

/**
 * Parses the lightweight YAML frontmatter used by Morse, Pi, and OpenCode
 * prompt templates without bringing in a full YAML dependency.
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) {
    return { args: [], body: raw.trim() };
  }

  const header = match[1] ?? '';
  const body = raw.slice(match[0].length).trim();
  const lines = header.split(/\r?\n/);

  let description: string | undefined;
  let argumentHint: string | undefined;
  let source: PromptTemplateSource | undefined;
  const rawArgs: Partial<PromptTemplateArg>[] = [];
  let inArguments = false;
  let currentArg: Partial<PromptTemplateArg> | null = null;

  const flushArg = () => {
    if (currentArg) {
      rawArgs.push(currentArg);
      currentArg = null;
    }
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }

    if (inArguments) {
      const itemMatch = /^\s*-\s*(?:([A-Za-z0-9_-]+)\s*:\s*(.*))?$/.exec(line);
      if (itemMatch && /^\s+-\s/.test(line)) {
        flushArg();
        currentArg = {};
        if (itemMatch[1]) {
          applyArgField(currentArg, itemMatch[1], itemMatch[2] ?? '');
        }
        continue;
      }
      const nestedMatch = /^\s{2,}([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (nestedMatch && currentArg) {
        applyArgField(currentArg, nestedMatch[1] ?? '', nestedMatch[2] ?? '');
        continue;
      }
      if (!/^\s/.test(line)) {
        flushArg();
        inArguments = false;
      } else {
        continue;
      }
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1] ?? '';
    const value = kvMatch[2] ?? '';

    switch (key) {
      case 'description':
        description = unquoteYamlScalar(value) || undefined;
        break;
      case 'argument-hint':
        argumentHint = unquoteYamlScalar(value) || undefined;
        break;
      case 'source':
        source = parseSource(unquoteYamlScalar(value));
        break;
      case 'arguments':
        if (!value.trim()) {
          inArguments = true;
        }
        break;
    }
  }
  flushArg();

  const args: PromptTemplateArg[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const finalized = finalizePartialArg(rawArgs[i] ?? {}, i);
    if (finalized) args.push(finalized);
  }

  return {
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(source ? { source } : {}),
    args,
    body,
  };
}

/**
 * Serializes a canonical `PromptTemplate` back to clean Markdown + YAML
 * frontmatter for storage under `~/.morse/prompts` or `<cwd>/.morse/prompts`.
 */
export function serializePromptTemplate(
  template: Pick<
    PromptTemplate,
    'description' | 'argumentHint' | 'args' | 'body' | 'source'
  >,
): string {
  const lines: string[] = [];
  if (template.description?.trim()) {
    lines.push(`description: ${quoteYamlScalar(template.description.trim())}`);
  }
  const hint =
    template.argumentHint?.trim() || deriveArgumentHint(template.args);
  if (hint) {
    lines.push(`argument-hint: ${quoteYamlScalar(hint)}`);
  }
  if (template.source && template.source !== 'morse') {
    lines.push(`source: ${template.source}`);
  }
  if (template.args.length > 0) {
    lines.push('arguments:');
    for (const arg of template.args) {
      lines.push(`  - name: ${quoteYamlScalar(arg.name)}`);
      if (arg.label && arg.label !== humanizeArgName(arg.name)) {
        lines.push(`    label: ${quoteYamlScalar(arg.label)}`);
      }
      if (arg.description?.trim()) {
        lines.push(`    description: ${quoteYamlScalar(arg.description.trim())}`);
      }
      if (arg.defaultValue !== undefined) {
        lines.push(`    default: ${quoteYamlScalar(arg.defaultValue)}`);
      }
      lines.push(`    required: ${arg.required ? 'true' : 'false'}`);
      if (arg.placeholder?.trim()) {
        lines.push(`    placeholder: ${quoteYamlScalar(arg.placeholder.trim())}`);
      }
      if (arg.variadic) {
        lines.push('    variadic: true');
      }
      if (arg.inputType && arg.inputType !== 'text') {
        lines.push(`    inputType: ${quoteYamlScalar(arg.inputType)}`);
      }
      if (arg.codeLanguage?.trim()) {
        lines.push(`    codeLanguage: ${quoteYamlScalar(arg.codeLanguage.trim())}`);
      }
      if (arg.position !== undefined) {
        lines.push(`    position: ${arg.position}`);
      }
      if (arg.sliceLength !== undefined) {
        lines.push(`    sliceLength: ${arg.sliceLength}`);
      }
    }
  }

  const body = template.body.trim();
  if (lines.length === 0) {
    return `${body}\n`;
  }
  return `---\n${lines.join('\n')}\n---\n${body}\n`;
}

export function parseArgumentHint(hint: string | undefined): HintToken[] {
  if (!hint) return [];
  const tokens: HintToken[] = [];
  for (const match of hint.matchAll(HINT_TOKEN_RE)) {
    const rawRequired = match[1];
    const rawOptional = match[2];
    const raw = (rawRequired ?? rawOptional ?? '').trim();
    if (!raw) continue;
    const variadic = raw.endsWith('...');
    const label = (variadic ? raw.slice(0, -3) : raw).trim();
    if (!label) continue;
    tokens.push({
      label,
      required: rawRequired !== undefined,
      variadic,
    });
  }
  return tokens;
}

export function humanizeArgName(name: string): string {
  if (/^\d+$/.test(name)) return `Argument ${name}`;
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function slugifyArgName(raw: string, fallback: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || fallback;
}

function firstNonEmptyLine(body: string): string | undefined {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function buildTemplateId(
  scope: PromptTemplateScope,
  name: string,
  source: PromptTemplateSource,
): string {
  return source === 'morse' ? `${scope}:${name}` : `${source}:${scope}:${name}`;
}

export function detectPromptTemplateSource(raw: string): PromptTemplateSource {
  const parsed = parseFrontmatter(raw);
  if (parsed.source) return parsed.source;
  if (parsed.args.length > 0 || /\{\{\s*[A-Za-z0-9_-]+/.test(parsed.body)) {
    return 'morse';
  }
  if (
    /\$\{(?:\d+|@|ARGUMENTS)(?::|\})|\$(?:\d+|@)\b/.test(parsed.body) ||
    Boolean(parsed.argumentHint)
  ) {
    return 'pi';
  }
  if (/\$ARGUMENTS\b/.test(parsed.body)) {
    return 'opencode';
  }
  return 'morse';
}

function ensureUniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) {
    suffix++;
  }
  const unique = `${base}_${suffix}`;
  used.add(unique);
  return unique;
}

/**
 * Normalizes a Pi prompt template (`$1`, `${1:-default}`, `$@`, `$ARGUMENTS`,
 * `${@:N}`, `${@:N:L}`, `argument-hint`) into Morse's canonical IR.
 */
export function normalizePiTemplate(
  raw: string,
  options: NormalizePromptTemplateOptions = {},
): PromptTemplate {
  const parsed = parseFrontmatter(raw);
  const hints = parseArgumentHint(parsed.argumentHint);
  const scope: PromptTemplateScope = options.scope ?? 'global';
  const name = normalizePromptTemplateName(options.name ?? 'untitled') || 'untitled';

  const byKey = new Map<string, PromptTemplateArg>();
  const usedNames = new Set<string>();

  const registerArg = (
    key: string,
    info: {
      position: number;
      defaultValue?: string;
      variadic?: boolean;
      sliceLength?: number;
      fallbackName: string;
      fallbackLabel: string;
    },
  ): PromptTemplateArg => {
    const existing = byKey.get(key);
    if (existing) {
      if (existing.defaultValue === undefined && info.defaultValue !== undefined) {
        existing.defaultValue = info.defaultValue;
        existing.required = false;
      }
      if (info.variadic) {
        existing.variadic = true;
      }
      if (existing.sliceLength === undefined && info.sliceLength !== undefined) {
        existing.sliceLength = info.sliceLength;
      }
      return existing;
    }

    const hint = hints[info.position - 1];
    const argName = ensureUniqueName(
      hint ? slugifyArgName(hint.label, info.fallbackName) : info.fallbackName,
      usedNames,
    );
    const hasDefault = info.defaultValue !== undefined;
    const required = hasDefault ? false : (hint?.required ?? true);

    const created: PromptTemplateArg = {
      name: argName,
      label: hint?.label ?? info.fallbackLabel,
      ...(hasDefault ? { defaultValue: info.defaultValue } : {}),
      required,
      ...(info.variadic || hint?.variadic ? { variadic: true } : {}),
      position: info.position,
      ...(info.sliceLength !== undefined ? { sliceLength: info.sliceLength } : {}),
    };
    byKey.set(key, created);
    return created;
  };

  const normalizedBody = parsed.body.replace(
    PI_PLACEHOLDER_RE,
    (
      _full,
      sliceAllPart?: string,
      sliceStartRaw?: string,
      sliceLenRaw?: string,
      sliceDefault?: string,
      argumentsDefault?: string,
      posBracedRaw?: string,
      posBracedDefault?: string,
      bareToken?: string,
    ) => {
      // Case 1: ${@:...} or ${@}
      if (_full.startsWith('${@')) {
        const position = sliceStartRaw ? Number.parseInt(sliceStartRaw, 10) : 1;
        const sliceLength = sliceLenRaw ? Number.parseInt(sliceLenRaw, 10) : undefined;
        const key =
          sliceAllPart !== undefined
            ? `slice:${position}:${sliceLength ?? '*'}`
            : 'arguments';
        const fallbackName =
          position > 1 ? `args_${position}` : 'arguments';
        const fallbackLabel =
          position > 1 ? `Arguments (from ${position})` : 'Arguments';
        const arg = registerArg(key, {
          position: Math.max(1, position),
          defaultValue: sliceDefault,
          variadic: true,
          sliceLength,
          fallbackName,
          fallbackLabel,
        });
        return `{{${arg.name}}}`;
      }

      // Case 2: ${ARGUMENTS:-default} or ${ARGUMENTS}
      if (_full.startsWith('${ARGUMENTS')) {
        const arg = registerArg('arguments', {
          position: 1,
          defaultValue: argumentsDefault,
          variadic: true,
          fallbackName: 'arguments',
          fallbackLabel: 'Arguments',
        });
        return `{{${arg.name}}}`;
      }

      // Case 3: ${N:-default} or ${N}
      if (posBracedRaw !== undefined) {
        const position = Math.max(1, Number.parseInt(posBracedRaw, 10));
        const arg = registerArg(`pos:${position}`, {
          position,
          defaultValue: posBracedDefault,
          fallbackName: `arg_${position}`,
          fallbackLabel: `Argument ${position}`,
        });
        return `{{${arg.name}}}`;
      }

      // Case 4: $ARGUMENTS, $@, $N
      if (bareToken === 'ARGUMENTS' || bareToken === '@') {
        const arg = registerArg('arguments', {
          position: 1,
          variadic: true,
          fallbackName: 'arguments',
          fallbackLabel: 'Arguments',
        });
        return `{{${arg.name}}}`;
      }

      const position = Math.max(1, Number.parseInt(bareToken ?? '1', 10));
      const arg = registerArg(`pos:${position}`, {
        position,
        fallbackName: `arg_${position}`,
        fallbackLabel: `Argument ${position}`,
      });
      return `{{${arg.name}}}`;
    },
  );

  const args = [...byKey.values()].sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0),
  );
  const description = parsed.description ?? firstNonEmptyLine(parsed.body);
  const argumentHint = parsed.argumentHint ?? deriveArgumentHint(args);

  return {
    id: buildTemplateId(scope, name, 'pi'),
    name,
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    args,
    body: normalizedBody,
    source: 'pi',
    scope,
    ...(options.filePath ? { filePath: options.filePath } : {}),
    editable: options.editable ?? true,
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  };
}

/**
 * Normalizes an OpenCode command markdown file (`$ARGUMENTS` + frontmatter)
 * into Morse's canonical IR.
 */
export function normalizeOpenCodeTemplate(
  raw: string,
  options: NormalizePromptTemplateOptions = {},
): PromptTemplate {
  const normalized = normalizePiTemplate(raw, options);
  const scope = options.scope ?? 'global';
  const name = normalizePromptTemplateName(options.name ?? 'untitled') || 'untitled';
  return {
    ...normalized,
    id: buildTemplateId(scope, name, 'opencode'),
    source: 'opencode',
  };
}

/**
 * Normalizes Morse's native template format (`{{name}}`, `{{name:default}}`,
 * `{{name?}}`, optional `arguments:` frontmatter). If no Morse placeholders
 * or explicit arguments exist and Pi/OpenCode `$1`/`$ARGUMENTS` syntax is
 * detected, normalizes via the Pi adapter seamlessly.
 */
export function normalizeMorseTemplate(
  raw: string,
  options: NormalizePromptTemplateOptions = {},
): PromptTemplate {
  const parsed = parseFrontmatter(raw);
  const scope: PromptTemplateScope = options.scope ?? 'global';
  const name = normalizePromptTemplateName(options.name ?? 'untitled') || 'untitled';

  const hasMorsePlaceholders = /\{\{\s*[A-Za-z0-9_-]+/.test(parsed.body);
  if (!hasMorsePlaceholders && parsed.args.length === 0) {
    const detected = detectPromptTemplateSource(raw);
    if (detected === 'pi' || detected === 'opencode') {
      const converted =
        detected === 'opencode'
          ? normalizeOpenCodeTemplate(raw, options)
          : normalizePiTemplate(raw, options);
      return {
        ...converted,
        id: buildTemplateId(scope, name, parsed.source ?? detected),
        source: parsed.source ?? detected,
      };
    }
  }

  const byName = new Map<string, PromptTemplateArg>();
  const orderedNames: string[] = [];
  for (const arg of parsed.args) {
    byName.set(arg.name, { ...arg });
    orderedNames.push(arg.name);
  }

  const normalizedBody = parsed.body.replace(
    MORSE_PLACEHOLDER_RE,
    (_match, argName: string, optionalMark?: string, inlineDefault?: string) => {
      const existing = byName.get(argName);
      if (existing) {
        if (existing.defaultValue === undefined && inlineDefault !== undefined) {
          existing.defaultValue = inlineDefault;
          existing.required = false;
        }
        if (optionalMark === '?') {
          existing.required = false;
        }
      } else {
        const position = orderedNames.length + 1;
        const created: PromptTemplateArg = {
          name: argName,
          label: humanizeArgName(argName),
          ...(inlineDefault !== undefined ? { defaultValue: inlineDefault } : {}),
          required: optionalMark !== '?' && inlineDefault === undefined,
          position,
        };
        byName.set(argName, created);
        orderedNames.push(argName);
      }
      return `{{${argName}}}`;
    },
  );

  const args = orderedNames
    .map((argName, idx) => {
      const arg = byName.get(argName)!;
      return {
        ...arg,
        position: arg.position ?? idx + 1,
      };
    })
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const source = parsed.source ?? 'morse';
  const description = parsed.description ?? firstNonEmptyLine(parsed.body);
  const argumentHint = parsed.argumentHint ?? deriveArgumentHint(args);

  return {
    id: buildTemplateId(scope, name, source),
    name,
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    args,
    body: normalizedBody,
    source,
    scope,
    ...(options.filePath ? { filePath: options.filePath } : {}),
    editable: options.editable ?? true,
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  };
}

/**
 * Entry point for normalizing raw prompt template text from any supported
 * format (`morse`, `pi`, `opencode`, or `auto`) into Morse's canonical IR.
 */
export function normalizePromptTemplate(
  raw: string,
  options: NormalizePromptTemplateOptions = {},
): PromptTemplate {
  const source =
    !options.source || options.source === 'auto'
      ? detectPromptTemplateSource(raw)
      : options.source;
  switch (source) {
    case 'pi':
      return normalizePiTemplate(raw, options);
    case 'opencode':
      return normalizeOpenCodeTemplate(raw, options);
    case 'morse':
    default:
      return normalizeMorseTemplate(raw, options);
  }
}
