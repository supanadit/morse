import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ComposerStateService } from './composer-state.service';

describe('ComposerStateService', () => {
  const storage = new Map<string, string>();
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
        clear: () => storage.clear(),
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalLocalStorage,
    });
  });

  it('isolates drafts and dropdown controls per session and persists across reloads', () => {
    const first = new ComposerStateService();
    first.setDraft('sess-1', 'Draft for session 1', [
      {
        id: 'att-1',
        name: 'notes.txt',
        mimeType: 'text/plain',
        size: 12,
        textContent: 'hello world!',
      },
    ]);
    first.patchControls('sess-1', {
      engineId: 'claude',
      modeId: 'plan',
      modelId: 'claude-opus',
      thinkingLevel: 'high',
    });

    // Session 2 stays completely isolated
    expect(first.getDraft('sess-2')).toEqual({ text: '', attachments: [] });
    expect(first.getControls('sess-2')).toBeUndefined();

    // Rehydrating in a fresh service instance simulates a full page refresh
    const reloaded = new ComposerStateService();
    expect(reloaded.getDraft('sess-1').text).toBe('Draft for session 1');
    expect(reloaded.getDraft('sess-1').attachments).toHaveLength(1);
    expect(reloaded.getControls('sess-1')).toEqual({
      engineId: 'claude',
      modeId: 'plan',
      modelId: 'claude-opus',
      thinkingLevel: 'high',
    });
    expect(reloaded.getDraft('sess-2').text).toBe('');
  });

  it('rekeys draft tabs onto real sessions and keeps controls after clearDraft', () => {
    const svc = new ComposerStateService();
    svc.setDraft('draft:abc', 'Pending prompt', []);
    svc.patchControls('draft:abc', {
      engineId: 'antigravity',
      modeId: 'plan',
      modelId: 'gemini-neon',
      thinkingLevel: 'high',
    });

    svc.rekeySession('draft:abc', 'sess-real');
    expect(svc.getDraft('draft:abc').text).toBe('');
    expect(svc.getControls('draft:abc')).toBeUndefined();
    expect(svc.getDraft('sess-real').text).toBe('Pending prompt');
    expect(svc.getControls('sess-real')?.modeId).toBe('plan');

    // Sending clears draft text/attachments while keeping chosen dropdown controls
    svc.clearDraft('sess-real');
    expect(svc.getDraft('sess-real').text).toBe('');
    expect(svc.getControls('sess-real')?.modeId).toBe('plan');

    // Permanent deletion clears both
    svc.deleteSession('sess-real');
    expect(svc.getControls('sess-real')).toBeUndefined();
  });
});
