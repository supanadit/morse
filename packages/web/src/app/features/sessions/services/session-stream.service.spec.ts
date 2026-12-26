import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionApiService, type SessionStreamEvent } from '@core/api/session-api.service';
import { SessionStreamService } from './session-stream.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';

describe('SessionStreamService', () => {
  let apiMock: {
    subscribeGlobalSessionEvents: ReturnType<typeof vi.fn>;
    subscribeSessionEvents: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    apiMock = {
      subscribeGlobalSessionEvents: vi.fn(() => vi.fn()),
      subscribeSessionEvents: vi.fn(() => vi.fn()),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: SessionApiService, useValue: apiMock },
        { provide: VsCodeBridgeService, useValue: { isVsCode: false } },
      ],
    });
  });

  it('connects global stream on start and cleans up on stop', () => {
    const unsubGlobal = vi.fn();
    apiMock.subscribeGlobalSessionEvents.mockReturnValue(unsubGlobal);

    const stream = TestBed.inject(SessionStreamService);
    stream.start({
      getActiveSessionId: () => null,
      isStreaming: () => false,
      onGlobalEvent: vi.fn(),
      onGlobalReconnect: vi.fn(),
      onReloadSessions: vi.fn(),
      onSessionEvent: vi.fn(),
      onRefreshActiveSession: vi.fn(),
    });

    expect(apiMock.subscribeGlobalSessionEvents).toHaveBeenCalledTimes(1);
    stream.stop();
    expect(unsubGlobal).toHaveBeenCalledTimes(1);
  });

  it('forwards session events only for the active stream session id', async () => {
    let emitEvent!: (event: SessionStreamEvent) => void;
    let triggerOpen!: () => void;
    apiMock.subscribeSessionEvents.mockImplementation(
      (_id: string, onEvent: (e: SessionStreamEvent) => void, onOpen?: () => void) => {
        emitEvent = onEvent;
        triggerOpen = () => onOpen?.();
        return vi.fn();
      },
    );

    const onSessionEvent = vi.fn();
    const stream = TestBed.inject(SessionStreamService);
    stream.start({
      getActiveSessionId: () => 'sess-1',
      isStreaming: () => false,
      onGlobalEvent: vi.fn(),
      onGlobalReconnect: vi.fn(),
      onReloadSessions: vi.fn(),
      onSessionEvent,
      onRefreshActiveSession: vi.fn(),
    });

    const p = stream.connectSession('sess-1');
    triggerOpen();
    await p;

    emitEvent({ type: 'turn/done' });
    expect(onSessionEvent).toHaveBeenCalledWith('sess-1', { type: 'turn/done' });

    stream.disconnectSession();
    expect(stream.currentStreamSessionId).toBeNull();
  });
});
