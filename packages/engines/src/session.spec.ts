import type { Engine, EngineEvent, EnginePromptOptions } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import type { AcpClient } from './acp/client.js';
import { AcpSession } from './acp/session.js';
import { BaseEngineSession, collectPromptImages } from './session.js';

class TestSession extends BaseEngineSession {
  readonly disposed = vi.fn(async () => {});
  readonly sent = vi.fn(async () => {});

  async prompt(_text: string, _options?: EnginePromptOptions): Promise<void> {
    await this.runPromptTurn(() => this.sent());
  }

  async abort(): Promise<void> {
    this.settlePrompt();
  }

  protected override async disposeResources(): Promise<void> {
    await this.disposed();
  }
}

const dummyEngine = { id: 'test' } as unknown as Engine;

describe('BaseEngineSession', () => {
  it('hydrates metadata, dispatches updates, and runs close idempotently', async () => {
    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    const onClose = vi.fn();

    const session = new TestSession('s1', '/tmp', dummyEngine, {
      models: [{ id: 'm1', name: 'Model 1' }],
      currentModelId: 'm1',
      modes: [{ id: 'code', name: 'Code' }],
      currentModeId: 'code',
      thinkingLevels: [{ id: 'high', name: 'High' }],
      currentThinkingLevel: 'high',
      commands: [{ name: 'compact' }],
      onEngineEvent: (event) => engineEvents.push(event),
      onClose,
    });

    session.onEvent((event) => sessionEvents.push(event));
    session.dispatchUpdate({ sessionUpdate: 'agent_message_chunk', text: 'hi' });

    expect(session.models).toHaveLength(1);
    expect(session.currentModelId).toBe('m1');
    expect(session.modes).toHaveLength(1);
    expect(session.thinkingLevels).toHaveLength(1);
    expect(session.commands).toHaveLength(1);
    expect(sessionEvents).toHaveLength(1);
    expect(engineEvents).toHaveLength(1);

    await session.close();
    await session.close();
    expect(session.disposed).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('rejects concurrent prompt calls instead of stranding the earlier waiter', async () => {
    const session = new TestSession('s1', '/tmp', dummyEngine);
    const first = session.prompt('first');

    await expect(session.prompt('second')).rejects.toThrow(
      'already in progress',
    );

    session.settlePrompt();
    await expect(first).resolves.toBeUndefined();
  });

  it('rejects prompts on closed sessions', async () => {
    const session = new TestSession('s1', '/tmp', dummyEngine);
    await session.close();
    await expect(session.prompt('after close')).rejects.toThrow(
      'Session is closed.',
    );
  });
});

describe('collectPromptImages', () => {
  it('merges legacy images and media image entries while ignoring non-images', () => {
    const result = collectPromptImages({
      images: [{ mimeType: 'image/png', data: 'a' }],
      media: [
        { kind: 'image', mimeType: 'image/jpeg', data: 'b' },
        { kind: 'audio', mimeType: 'audio/wav', data: 'c' },
      ],
    });
    expect(result).toEqual([
      { mimeType: 'image/png', data: 'a' },
      { mimeType: 'image/jpeg', data: 'b' },
    ]);
  });
});

describe('AcpSession mention delivery', () => {
  it('attaches resource_link blocks only when agent advertises embeddedContext', async () => {
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' }));
    const mockClient = {
      isRunning: true,
      prompt: promptSpy,
      cancel: vi.fn(async () => {}),
    } as unknown as AcpClient;

    const mention = {
      path: 'src/index.ts',
      absolutePath: '/work/src/index.ts',
      kind: 'file' as const,
      startLine: 10,
      endLine: 20,
      mimeType: 'text/typescript',
    };

    const withContext = new AcpSession('s1', '/work', dummyEngine, mockClient, {
      supportsClose: false,
      supportsEmbeddedContext: true,
    });
    await withContext.prompt('Check @src/index.ts:10-20', {
      mentions: [mention],
    });
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: 's1',
      prompt: [
        expect.objectContaining({
          type: 'resource_link',
          name: 'src/index.ts',
          description: 'Workspace file (lines 10-20)',
          mimeType: 'text/typescript',
        }),
        { type: 'text', text: 'Check @src/index.ts:10-20' },
      ],
    });

    const withoutContext = new AcpSession('s2', '/work', dummyEngine, mockClient, {
      supportsClose: false,
      supportsEmbeddedContext: false,
    });
    await withoutContext.prompt('Check @src/index.ts:10-20', {
      mentions: [mention],
    });
    expect(promptSpy).toHaveBeenLastCalledWith({
      sessionId: 's2',
      prompt: [{ type: 'text', text: 'Check @src/index.ts:10-20' }],
    });
  });
});
