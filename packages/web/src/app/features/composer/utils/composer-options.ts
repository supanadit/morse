import type {
  EngineCapabilitiesDto,
  EngineInfo,
  EngineTuiAction,
  PromptAttachment,
  PromptTemplate,
  SlashCommandOption,
} from '@morse/protocol';
import type { DropdownOption } from '@shared/ui/ui-dropdown/ui-dropdown';
import {
  BUILTIN_SLASH_COMMANDS,
  type PaletteCommand,
} from './composer-slash';

export interface ComposerModelOption {
  id: string;
  label: string;
  provider?: string;
  description?: string;
  contextWindow?: number;
  outputLimit?: number;
  capabilities?: string[];
}

export function mediaKindOf(
  att: PromptAttachment,
): 'image' | 'audio' | 'video' | undefined {
  if (att.mimeType.startsWith('image/')) return 'image';
  if (att.mimeType.startsWith('audio/')) return 'audio';
  if (att.mimeType.startsWith('video/')) return 'video';
  return undefined;
}

export function formatContextLimit(
  tokens: number | undefined,
): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

export function computeAttachmentWarnings(
  attachments: readonly PromptAttachment[],
  model: ComposerModelOption | undefined,
  engineCapabilities: EngineCapabilitiesDto | undefined,
  engineLabel: string | undefined,
): string[] {
  if (attachments.length === 0) return [];
  const modelCaps = model?.capabilities;
  const promptMedia = engineCapabilities?.promptMedia;
  const engineName = engineLabel || 'Current';
  const warnings = new Set<string>();

  for (const att of attachments) {
    const kind = mediaKindOf(att);
    if (!kind) continue;
    const modelKnown = Array.isArray(modelCaps) && modelCaps.length > 0;
    const modelSupports = !modelKnown || modelCaps.includes(kind);
    if (!modelSupports) {
      warnings.add(
        `Selected model (${model?.label ?? 'current'}) does not support ${kind} input.`,
      );
    }
    if (promptMedia && promptMedia[kind] === false) {
      warnings.add(
        modelSupports && modelKnown
          ? `${engineName} ACP agent does not support ${kind} input (even though the selected model supports it).`
          : `${engineName} ACP agent does not support ${kind} input.`,
      );
    }
  }
  return [...warnings];
}

export function buildEngineDropdownOptions(
  engines: readonly EngineInfo[],
): DropdownOption[] {
  return engines.map((e) => ({
    id: e.id,
    label: e.name,
    badge: e.available ? undefined : 'Unavailable',
    disabled: !e.available,
  }));
}

export function buildModelDropdownOptions(
  models: readonly ComposerModelOption[],
): DropdownOption[] {
  return models.map((m) => {
    const slash = !m.provider && m.id.includes('/') ? m.id.indexOf('/') : -1;
    const group =
      m.provider ?? (slash > 0 ? m.id.slice(0, slash) : undefined);
    const cleanLabel =
      group && m.label.startsWith(`${group}/`)
        ? m.label.slice(group.length + 1)
        : m.label;
    return {
      id: m.id,
      label: cleanLabel,
      group,
      description: m.description,
      tags: m.capabilities,
      meta: formatContextLimit(m.contextWindow),
    };
  });
}

export function mergePaletteCommands(
  tuiActions: readonly EngineTuiAction[],
  commands: readonly SlashCommandOption[],
  promptTemplates: readonly PromptTemplate[] = [],
): PaletteCommand[] {
  const merged = new Map<string, PaletteCommand>();
  for (const cmd of BUILTIN_SLASH_COMMANDS) {
    merged.set(cmd.name, cmd);
  }
  for (const tpl of promptTemplates) {
    if (merged.has(tpl.name) && merged.get(tpl.name)?.builtin) {
      continue;
    }
    const existing = merged.get(tpl.name);
    if (existing?.template && existing.template.scope === 'project' && tpl.scope !== 'project') {
      continue;
    }
    merged.set(tpl.name, {
      name: tpl.name,
      description: tpl.description,
      inputHint: tpl.argumentHint,
      template: tpl,
    });
  }
  for (const action of tuiActions) {
    const slash = action.slashCommand?.trim();
    if (!slash || merged.has(slash)) {
      continue;
    }
    merged.set(slash, {
      name: slash,
      description: action.description ?? action.label,
      tuiAction: action,
    });
  }
  for (const cmd of commands) {
    if (!merged.has(cmd.name)) {
      merged.set(cmd.name, cmd);
    }
  }
  return [...merged.values()];
}

export function filterPaletteCommands(
  all: readonly PaletteCommand[],
  query: string | null,
): PaletteCommand[] {
  if (query === null) {
    return [];
  }
  if (!query) {
    return [...all];
  }
  const q = query.toLowerCase();
  const prefix: PaletteCommand[] = [];
  const nameMatch: PaletteCommand[] = [];
  const descMatch: PaletteCommand[] = [];
  for (const cmd of all) {
    const nameLower = cmd.name.toLowerCase();
    if (nameLower.startsWith(q)) {
      prefix.push(cmd);
    } else if (nameLower.includes(q)) {
      nameMatch.push(cmd);
    } else if (cmd.description?.toLowerCase().includes(q)) {
      descMatch.push(cmd);
    }
  }
  return [...prefix, ...nameMatch, ...descMatch];
}
