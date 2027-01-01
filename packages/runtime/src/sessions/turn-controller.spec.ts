import { Engine, EngineSession, type EngineCapabilities, type EngineEvent } from '@morse/core';
import { describe, expect, it, vi } from 'vitest';
import { TurnController } from './turn-controller.js';

class StubEngine extends Engine {
  readonly id = 'stub';
  readonly name = 'Stub';
  readonly transport = 'acp';
  readonly command = 'stub';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: false,
    resume: false,
    messageEdit: false,
    messageFork: false,
  };
  async start() {}
  async stop() {}
  async createSession(): Promise<EngineSession> {
    throw new Error('unused');
  }
  async loadSession(): Promise<EngineSession> {
    throw new Error('unused');
  }
  async listSessions() {
    return [];
  }
  onEvent(_handler: (event: EngineEvent) => void) {
    return () => {};
  }
}

describe('TurnController', () => {
  it('returns idle when no turn is active', async () => {
    const controller = new TurnController();
    const onStopStarted = vi.fn();

    const result = await controller.stop(undefined, {
      wasActive: false,
      messages: [],
      activeSegmentStartIndex: 0,
      onStopStarted,
    });

    expect(result).toMatchObject({
      status: 'idle',
      method: 'none',
      guaranteed: true,
    });
    expect(onStopStarted).not.toHaveBeenCalled();
  });

  it('returns unowned honestly when no live engine handle exists', async () => {
    const controller = new TurnController();
    const onStopStarted = vi.fn();

    const result = await controller.stop(undefined, {
      wasActive: true,
      messages: [],
      activeSegmentStartIndex: 0,
      onStopStarted,
    });

    expect(result).toMatchObject({
      status: 'unowned',
      method: 'none',
      guaranteed: false,
    });
    expect(onStopStarted).toHaveBeenCalledTimes(1);
    expect(controller.phase).toBe('idle');
  });

  it('coalesces duplicate cooperative stops and allows force escalation without re-running onStopStarted', async () => {
    const controller = new TurnController();
    controller.begin();
    controller.markPromptInFlight(1);

    let resolveCooperative!: () => void;
    const stopCalls: Array<boolean> = [];
    const session = new (class extends EngineSession {
      override readonly isolatedProcess = true;
      async prompt() {}
      async abort() {}
      async close() {}
      override async stop(options?: { force?: boolean }) {
        const force = Boolean(options?.force);
        stopCalls.push(force);
        if (force) {
          resolveCooperative();
          return {
            status: 'forced' as const,
            method: 'kill' as const,
            guaranteed: true,
            durationMs: 1,
          };
        }
        await new Promise<void>((resolve) => {
          resolveCooperative = resolve;
        });
        return {
          status: 'stopped' as const,
          method: 'protocol' as const,
          guaranteed: true,
          durationMs: 1,
        };
      }
    })('s-1', '/repo', new StubEngine());

    const onStopStarted = vi.fn();
    const ctx = {
      wasActive: true,
      messages: [],
      activeSegmentStartIndex: 0,
      onStopStarted,
    };

    const first = controller.stop(session, ctx, { force: false });
    const duplicate = controller.stop(session, ctx, { force: false });
    expect(duplicate).toBe(first);
    expect(controller.phase).toBe('cancelling');
    expect(controller.shouldDropLiveUpdate()).toBe(true);

    const forced = controller.stop(session, ctx, { force: true });
    expect(controller.phase).toBe('terminating');

    const [firstRes, forcedRes] = await Promise.all([first, forced]);
    expect(firstRes.status).toBe('stopped');
    expect(forcedRes.status).toBe('forced');
    expect(stopCalls).toEqual([false, true]);
    expect(onStopStarted).toHaveBeenCalledTimes(1);
    expect(controller.phase).toBe('idle');

    controller.settlePrompt(1);
    expect(controller.shouldDropLiveUpdate()).toBe(false);
  });
});
