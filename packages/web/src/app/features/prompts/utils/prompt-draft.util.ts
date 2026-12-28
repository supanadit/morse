import {
  PROMPT_TEMPLATE_PLACEHOLDER_RE,
  type PromptTemplateArg,
} from '@morse/protocol';
import {
  nextEditableArgKey,
  type EditablePromptArg,
} from '@features/prompts/services/prompt-tabs.service';

export function toProtocolArgs(
  args: readonly EditablePromptArg[],
): PromptTemplateArg[] {
  return args.map((arg, idx) => ({
    name: arg.name.trim(),
    label: arg.label.trim() || arg.name.trim(),
    ...(arg.description.trim() ? { description: arg.description.trim() } : {}),
    ...(arg.hasDefault ? { defaultValue: arg.defaultValue } : {}),
    required: arg.required,
    ...(arg.placeholder.trim() ? { placeholder: arg.placeholder.trim() } : {}),
    ...(arg.variadic ? { variadic: true } : {}),
    ...(arg.inputType ? { inputType: arg.inputType } : {}),
    ...(arg.codeLanguage?.trim()
      ? { codeLanguage: arg.codeLanguage.trim() }
      : {}),
    position: idx + 1,
  }));
}

export function findPlaceholderNames(body: string): Set<string> {
  const names = new Set<string>();
  const re = new RegExp(PROMPT_TEMPLATE_PLACEHOLDER_RE.source, 'g');
  for (const match of body.matchAll(re)) {
    if (match[1]) names.add(match[1]);
  }
  return names;
}

export function findUnusedArgs(
  body: string,
  args: readonly EditablePromptArg[],
): EditablePromptArg[] {
  const used = findPlaceholderNames(body);
  return args.filter((arg) => !used.has(arg.name.trim()));
}

export function syncEditableArgsFromBody(
  rawBody: string,
  existingArgs: readonly EditablePromptArg[],
): {
  body: string;
  args: EditablePromptArg[];
  found: number;
  removed: EditablePromptArg[];
} {
  const byName = new Map(existingArgs.map((a) => [a.name, a]));
  const discovered: EditablePromptArg[] = [];
  const seen = new Set<string>();
  const re = new RegExp(PROMPT_TEMPLATE_PLACEHOLDER_RE.source, 'g');

  for (const match of rawBody.matchAll(re)) {
    const argName = match[1];
    if (!argName || seen.has(argName)) continue;
    seen.add(argName);
    const optionalMark = match[2];
    const inlineDefault = match[3];
    const existing = byName.get(argName);
    if (existing) {
      discovered.push({
        ...existing,
        ...(inlineDefault !== undefined && !existing.hasDefault
          ? {
              hasDefault: true,
              defaultValue: inlineDefault,
              required: false,
            }
          : {}),
        ...(optionalMark === '?' ? { required: false } : {}),
      });
    } else {
      discovered.push({
        key: nextEditableArgKey(),
        name: argName,
        label: argName
          .replace(/[_-]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase()),
        description: '',
        defaultValue: inlineDefault ?? '',
        hasDefault: inlineDefault !== undefined,
        required: optionalMark !== '?' && inlineDefault === undefined,
        placeholder: '',
        variadic: false,
      });
    }
  }

  if (discovered.length === 0) {
    return { body: rawBody, args: [...existingArgs], found: 0, removed: [] };
  }

  const discoveredNames = new Set(discovered.map((arg) => arg.name.trim()));
  const removed = existingArgs.filter(
    (arg) => !discoveredNames.has(arg.name.trim()),
  );

  const body = rawBody.replace(re, (_full, argName: string) => `{{${argName}}}`);
  return { body, args: discovered, found: discovered.length, removed };
}
