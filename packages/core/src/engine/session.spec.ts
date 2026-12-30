import { describe, expect, it, vi } from 'vitest';
import {
  applyEnginePreferences,
  type EngineSession,
} from './session.js';

function stubSession(overrides: Record<string, unknown> = {}): EngineSession {
  return {
    currentModelId: 'model-a',
    currentModeId: 'mode-a',
    currentThinkingLevel: 'low',
    models: [{ id: 'model-a', name: 'A' }, { id: 'model-b', name: 'B' }],
    modes: [{ id: 'mode-a', name: 'A' }, { id: 'mode-b', name: 'B' }],
    thinkingLevels: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    setModel: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    setThinkingLevel: vi.fn(async () => {}),
    ...overrides,
  } as unknown as EngineSession;
}

describe('applyEnginePreferences', () => {
  it('applies only preferences the session does not already use', async () => {
    const session = stubSession();

    await applyEnginePreferences(
      session,
      { modelId: 'model-b', modeId: 'mode-a', thinkingLevel: 'high' },
      'strict',
    );

    expect(session.setModel).toHaveBeenCalledWith('model-b');
    expect(session.setMode).not.toHaveBeenCalled();
    expect(session.setThinkingLevel).toHaveBeenCalledWith('high');
  });

  it('ignores the "default" model id and options the engine does not advertise', async () => {
    const session = stubSession();

    await applyEnginePreferences(
      session,
      { modelId: 'default', modeId: 'mode-z', thinkingLevel: 'ultra' },
      'strict',
    );

    expect(session.setModel).not.toHaveBeenCalled();
    expect(session.setMode).not.toHaveBeenCalled();
    expect(session.setThinkingLevel).not.toHaveBeenCalled();
  });

  it('rejects unsupported-but-advertised values in strict mode and propagates setter failures', async () => {
    const session = stubSession({
      setMode: vi.fn(async () => {
        throw new Error('agent refused');
      }),
    });

    await expect(
      applyEnginePreferences(session, { modeId: 'mode-b' }, 'strict'),
    ).rejects.toThrow('agent refused');
  });

  it('keeps engine defaults when a carried-over preference fails', async () => {
    const session = stubSession({
      setModel: vi.fn(async () => {
        throw new Error('agent refused');
      }),
    });

    await expect(
      applyEnginePreferences(
        session,
        { modelId: 'model-b', thinkingLevel: 'high' },
        'best-effort',
      ),
    ).resolves.toBeUndefined();

    expect(session.setModel).toHaveBeenCalledWith('model-b');
    expect(session.setThinkingLevel).toHaveBeenCalledWith('high');
  });
});
