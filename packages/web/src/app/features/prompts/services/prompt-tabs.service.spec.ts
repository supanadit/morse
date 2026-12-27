import { describe, expect, it } from 'vitest';
import { PromptTabsService, isPromptTabId } from './prompt-tabs.service';

describe('PromptTabsService', () => {
  it('opens, preserves unsaved drafts across tab switches, promotes after save, and closes', () => {
    const service = new PromptTabsService();

    const draftTab = service.openNew();
    expect(isPromptTabId(draftTab.id)).toBe(true);
    expect(draftTab.isNew).toBe(true);
    expect(service.openNew().id).toBe(draftTab.id);

    service.updateDraft(draftTab.id, {
      name: 'test',
      body: 'fff {{name}}',
      testValues: { name: 'world' },
      dirty: true,
    });

    // Re-opening preserves typed draft state.
    const revisited = service.openNew();
    expect(revisited.title).toBe('test');
    expect(revisited.draft.dirty).toBe(true);
    expect(revisited.draft.body).toBe('fff {{name}}');
    expect(revisited.draft.testValues).toEqual({ name: 'world' });

    const importTab = service.openImport();
    expect(importTab.mode).toBe('import');

    const saved = {
      id: 'global:test',
      name: 'test',
      args: [{ name: 'name', label: 'Name', required: true }],
      body: 'fff {{name}}',
      source: 'morse' as const,
      scope: 'global' as const,
      editable: true,
    };
    const promoted = service.markSaved(draftTab.id, saved);
    expect(promoted.id).toBe('prompt:global:test');
    expect(promoted.title).toBe('test');
    expect(promoted.draft.dirty).toBe(false);
    expect(promoted.draft.testValues).toEqual({ name: 'world' });
    expect(service.getTab(draftTab.id)).toBeUndefined();
    expect(service.findTabIdByTemplate(saved.id)).toBe(promoted.id);

    service.closeTab(promoted.id);
    expect(service.getTab(promoted.id)).toBeUndefined();
  });

  it('keeps unsaved edits when re-selecting an already-open saved template tab', () => {
    const service = new PromptTabsService();
    const tpl = {
      id: 'global:review',
      name: 'review',
      args: [],
      body: 'Original body',
      source: 'morse' as const,
      scope: 'global' as const,
      editable: true,
    };
    const tab = service.openTemplate(tpl);
    service.updateDraft(tab.id, { body: 'Edited body', dirty: true });

    const reopened = service.openTemplate(tpl);
    expect(reopened.draft.body).toBe('Edited body');
    expect(reopened.title).toBe('review');
    expect(reopened.draft.dirty).toBe(true);
  });
});
