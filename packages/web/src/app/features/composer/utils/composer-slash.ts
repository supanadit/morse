import type {
  EngineInfo,
  EngineTuiAction,
  PromptTemplate,
  SlashCommandOption,
} from '@morse/protocol';
import type { ModelOption } from '@features/composer/components/chat-composer/chat-composer';

export interface PaletteCommand extends SlashCommandOption {
  builtin?: boolean;
  tuiAction?: EngineTuiAction;
  template?: PromptTemplate;
}

export const BUILTIN_SLASH_COMMANDS: readonly PaletteCommand[] = [
  { name: 'new', description: 'Start a new session', builtin: true },
  {
    name: 'model',
    description: 'Select or switch model',
    inputHint: '[name]',
    builtin: true,
  },
  {
    name: 'thinking',
    description: 'Set thinking level',
    inputHint: '[level]',
    builtin: true,
  },
  {
    name: 'compact',
    description: 'Compact the current context (asks first)',
    inputHint: '[instructions]',
    builtin: true,
  },
  {
    name: 'switch',
    description: 'Switch engine mid-session with compact handoff',
    inputHint: '[engine]',
    builtin: true,
  },
  { name: 'prompts', description: 'Manage prompt templates', builtin: true },
  { name: 'keys', description: 'Keyboard shortcuts', builtin: true },
];

export type BuiltinSlashResolution =
  | { type: 'newSession' }
  | { type: 'openKeys' }
  | { type: 'openPrompts' }
  | { type: 'compact'; instructions?: string }
  | { type: 'openEnginePicker' }
  | { type: 'switchEngine'; engineId: string }
  | { type: 'openModelPicker' }
  | { type: 'setModel'; modelId: string; notice: string }
  | { type: 'openThinkingPicker'; notice: string }
  | { type: 'setThinking'; levelId: string; notice: string }
  | { type: 'notice'; notice: string }
  | null;

export interface ParsedSlashSubmit {
  name: string;
  arg?: string;
  tuiAction?: EngineTuiAction;
  template?: PromptTemplate;
  isBuiltin: boolean;
}

export function parseSlashSubmit(
  rawText: string,
  tuiActions: readonly EngineTuiAction[],
  templates: readonly PromptTemplate[] = [],
): ParsedSlashSubmit | null {
  const match = /^\/([\w./-]+)(?:[ \t]+([\s\S]+))?$/.exec(rawText);
  if (!match) return null;
  const name = match[1] ?? '';
  const arg = match[2]?.trim() || undefined;
  const isBuiltin = BUILTIN_SLASH_COMMANDS.some((c) => c.name === name);
  const template = isBuiltin
    ? undefined
    : (templates.find((t) => t.name === name && t.scope === 'project') ??
      templates.find((t) => t.name === name));
  const tuiAction =
    isBuiltin || template
      ? undefined
      : tuiActions.find((a) => a.slashCommand === name);
  if (!tuiAction && !template && !isBuiltin) return null;
  return { name, arg, tuiAction, template, isBuiltin };
}

export function resolveBuiltinSlashCommand(
  name: string,
  arg: string | undefined,
  context: {
    engines: readonly Pick<EngineInfo, 'id' | 'name' | 'available'>[];
    models: readonly ModelOption[];
    thinkingLevels: readonly ModelOption[];
  },
): BuiltinSlashResolution {
  switch (name) {
    case 'new':
      return { type: 'newSession' };
    case 'prompts':
      return { type: 'openPrompts' };
    case 'keys':
      return { type: 'openKeys' };
    case 'compact':
      return { type: 'compact', instructions: arg };
    case 'switch': {
      if (!arg) return { type: 'openEnginePicker' };
      const q = arg.toLowerCase();
      const available = context.engines.filter((e) => e.available);
      const match =
        available.find(
          (e) => e.id.toLowerCase() === q || e.name.toLowerCase() === q,
        ) ??
        available.find(
          (e) =>
            e.id.toLowerCase().includes(q) ||
            e.name.toLowerCase().includes(q),
        );
      if (!match) {
        return { type: 'notice', notice: `Engine "${arg}" is not available.` };
      }
      return { type: 'switchEngine', engineId: match.id };
    }
    case 'model': {
      if (!arg) return { type: 'openModelPicker' };
      const q = arg.toLowerCase();
      const exact = context.models.find(
        (m) => m.id.toLowerCase() === q || m.label.toLowerCase() === q,
      );
      const partial =
        exact ??
        context.models.find(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.label.toLowerCase().includes(q),
        );
      if (!partial) {
        return {
          type: 'notice',
          notice: `Model "${arg}" not found for this engine.`,
        };
      }
      return {
        type: 'setModel',
        modelId: partial.id,
        notice: `Switched model to ${partial.label}.`,
      };
    }
    case 'thinking': {
      const levels = context.thinkingLevels;
      if (levels.length === 0) {
        return {
          type: 'notice',
          notice: 'This model does not expose configurable thinking levels.',
        };
      }
      if (!arg) {
        return {
          type: 'openThinkingPicker',
          notice: `Available thinking levels: ${levels.map((l) => l.label).join(', ')}. Use /thinking <level>.`,
        };
      }
      const q = arg.toLowerCase();
      const found = levels.find(
        (l) => l.id.toLowerCase() === q || l.label.toLowerCase() === q,
      );
      if (!found) {
        return {
          type: 'notice',
          notice: `"${arg}" is not valid. Available: ${levels.map((l) => l.label).join(', ')}.`,
        };
      }
      return {
        type: 'setThinking',
        levelId: found.id,
        notice: `Thinking level set to ${found.label}.`,
      };
    }
    default:
      return null;
  }
}

export function highlightSlashMatch(
  text: string,
  query: string | null | undefined,
): Array<{ text: string; match: boolean }> {
  const q = query?.toLowerCase() ?? '';
  if (!q) {
    return [{ text, match: false }];
  }
  const idx = text.toLowerCase().indexOf(q);
  if (idx === -1) {
    return [{ text, match: false }];
  }
  const parts: Array<{ text: string; match: boolean }> = [];
  if (idx > 0) {
    parts.push({ text: text.slice(0, idx), match: false });
  }
  parts.push({ text: text.slice(idx, idx + q.length), match: true });
  if (idx + q.length < text.length) {
    parts.push({ text: text.slice(idx + q.length), match: false });
  }
  return parts;
}
