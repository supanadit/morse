import { Injectable, signal } from '@angular/core';
import type {
  PersistedPromptArg,
  PersistedPromptDraft,
  PersistedPromptTab,
  PromptTemplate,
} from '@morse/protocol';

export const PROMPT_TAB_PREFIX = 'prompt:';

export function isPromptTabId(id: string | null | undefined): boolean {
  return Boolean(id && id.startsWith(PROMPT_TAB_PREFIX));
}

export type EditablePromptArg = PersistedPromptArg;
export type PromptTabDraft = PersistedPromptDraft;
export type PromptTabState = PersistedPromptTab;

let draftArgSeq = 1;

export function nextEditableArgKey(): string {
  return `arg-${draftArgSeq++}`;
}

function createDraftFromTemplate(
  tpl: PromptTemplate | undefined,
  mode: 'edit' | 'import',
): PromptTabDraft {
  if (!tpl) {
    return {
      mode,
      previousName: undefined,
      editingScope: 'global',
      originalScope: null,
      source: 'morse',
      name: '',
      description: '',
      argumentHint: '',
      body: '',
      args: [],
      importSource: 'auto',
      importName: '',
      importRaw: '',
      testInlineArgs: '',
      testValues: {},
      dirty: false,
    };
  }
  return {
    mode: 'edit',
    previousName: tpl.name,
    editingScope: tpl.scope,
    originalScope: tpl.scope,
    source: tpl.source,
    name: tpl.name,
    description: tpl.description ?? '',
    argumentHint: tpl.argumentHint ?? '',
    body: tpl.body,
    args: tpl.args.map((arg) => ({
      key: nextEditableArgKey(),
      name: arg.name,
      label: arg.label,
      description: arg.description ?? '',
      defaultValue: arg.defaultValue ?? '',
      hasDefault: arg.defaultValue !== undefined,
      required: arg.required,
      placeholder: arg.placeholder ?? '',
      variadic: Boolean(arg.variadic),
      ...(arg.inputType ? { inputType: arg.inputType } : {}),
      ...(arg.codeLanguage ? { codeLanguage: arg.codeLanguage } : {}),
    })),
    importSource: 'auto',
    importName: '',
    importRaw: '',
    testInlineArgs: '',
    testValues: {},
    dirty: false,
  };
}

function titleForTab(
  draft: PromptTabDraft,
  isNew: boolean,
): string {
  const cleanName = draft.name.trim().replace(/^\/+/, '');
  return draft.mode === 'import' && !cleanName
    ? 'Import template'
    : cleanName
      ? cleanName
      : isNew
        ? 'New template'
        : 'Template';
}

/**
 * Tracks open prompt template editor tabs and their live unsaved drafts so
 * switching to a session tab and back never loses typed changes.
 */
@Injectable({ providedIn: 'root' })
export class PromptTabsService {
  private readonly _tabs = signal<Record<string, PromptTabState>>({});
  readonly tabs = this._tabs.asReadonly();

  getTab(id: string | null | undefined): PromptTabState | undefined {
    if (!id) return undefined;
    return this._tabs()[id];
  }

  openTemplate(tpl: PromptTemplate): PromptTabState {
    const id = `${PROMPT_TAB_PREFIX}${tpl.id}`;
    const existing = this._tabs()[id];
    if (existing) {
      // Preserve in-progress edits if the tab is already open.
      if (existing.draft.dirty) {
        return existing;
      }
      const refreshed: PromptTabState = {
        ...existing,
        title: tpl.name,
        tooltip: `${tpl.scope}: /${tpl.name}`,
        template: tpl,
        draft: createDraftFromTemplate(tpl, 'edit'),
      };
      this._tabs.update((prev) => ({ ...prev, [id]: refreshed }));
      return refreshed;
    }
    const state: PromptTabState = {
      id,
      mode: 'edit',
      title: tpl.name,
      tooltip: `${tpl.scope}: /${tpl.name}`,
      template: tpl,
      isNew: false,
      draft: createDraftFromTemplate(tpl, 'edit'),
    };
    this._tabs.update((prev) => ({ ...prev, [id]: state }));
    return state;
  }

  openNew(): PromptTabState {
    const id = `${PROMPT_TAB_PREFIX}new`;
    const existing = this._tabs()[id];
    if (existing) {
      return existing;
    }
    const draft = createDraftFromTemplate(undefined, 'edit');
    const state: PromptTabState = {
      id,
      mode: 'edit',
      title: titleForTab(draft, true),
      tooltip: 'Create a new prompt template',
      isNew: true,
      draft,
    };
    this._tabs.update((prev) => ({ ...prev, [id]: state }));
    return state;
  }

  openImport(): PromptTabState {
    const id = `${PROMPT_TAB_PREFIX}import`;
    const existing = this._tabs()[id];
    if (existing) {
      return existing;
    }
    const draft = createDraftFromTemplate(undefined, 'import');
    const state: PromptTabState = {
      id,
      mode: 'import',
      title: titleForTab(draft, true),
      tooltip: 'Normalize a Pi, OpenCode, or Morse Markdown template',
      isNew: true,
      draft,
    };
    this._tabs.update((prev) => ({ ...prev, [id]: state }));
    return state;
  }

  updateDraft(tabId: string, patch: Partial<PromptTabDraft>): void {
    this._tabs.update((prev) => {
      const current = prev[tabId];
      if (!current) return prev;
      const nextDraft: PromptTabDraft = {
        ...current.draft,
        ...patch,
      };
      const nextState: PromptTabState = {
        ...current,
        mode: nextDraft.mode,
        title: titleForTab(nextDraft, current.isNew),
        draft: nextDraft,
      };
      return { ...prev, [tabId]: nextState };
    });
  }

  /**
   * Updates tab metadata after a template is saved (handles rename/new -> saved).
   */
  markSaved(tabId: string, saved: PromptTemplate): PromptTabState {
    const existing = this._tabs()[tabId];
    const cleanDraft: PromptTabDraft = {
      ...createDraftFromTemplate(saved, 'edit'),
      testInlineArgs: existing?.draft.testInlineArgs ?? '',
      testValues: existing?.draft.testValues ?? {},
      dirty: false,
    };
    const nextState: PromptTabState = {
      id: `${PROMPT_TAB_PREFIX}${saved.id}`,
      mode: 'edit',
      title: saved.name,
      tooltip: `${saved.scope}: /${saved.name}`,
      template: saved,
      isNew: false,
      draft: cleanDraft,
    };
    this._tabs.update((prev) => {
      const copy = { ...prev };
      if (tabId !== nextState.id) {
        delete copy[tabId];
      }
      copy[nextState.id] = nextState;
      return copy;
    });
    return nextState;
  }

  closeTab(id: string): void {
    this._tabs.update((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  }

  findTabIdByTemplate(templateId: string): string | undefined {
    const target = `${PROMPT_TAB_PREFIX}${templateId}`;
    return target in this._tabs() ? target : undefined;
  }

  restoreTabs(tabs: Record<string, PromptTabState>): void {
    const next: Record<string, PromptTabState> = {};
    for (const [id, tab] of Object.entries(tabs)) {
      if (isPromptTabId(id) && tab?.draft) {
        next[id] = {
          ...tab,
          id,
          title: titleForTab(tab.draft, tab.isNew),
        };
      }
    }
    this._tabs.set(next);
  }

  clearAll(): void {
    this._tabs.set({});
  }
}
