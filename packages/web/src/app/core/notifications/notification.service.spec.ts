import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { NotificationService } from './notification.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';

class MockBrowserNotification {
  static permission: NotificationPermission = 'granted';
  static instances: MockBrowserNotification[] = [];
  static requestPermission = vi.fn(async () => 'granted' as NotificationPermission);

  readonly title: string;
  readonly options?: NotificationOptions;
  closed = false;
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(title: string, options?: NotificationOptions) {
    this.title = title;
    this.options = options;
    MockBrowserNotification.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.onclose?.();
  }
}

describe('NotificationService', () => {
  const originalNotification = globalThis.Notification;
  let hiddenValue = false;
  let hasFocusValue = true;

  function setup(options?: { isVsCode?: boolean }) {
    MockBrowserNotification.instances = [];
    MockBrowserNotification.permission = 'granted';
    hiddenValue = false;
    hasFocusValue = true;

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: MockBrowserNotification,
    });
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hiddenValue);
    vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocusValue);

    TestBed.configureTestingModule({
      providers: [
        NotificationService,
        {
          provide: VsCodeBridgeService,
          useValue: {
            isVsCode: options?.isVsCode ?? false,
          },
        },
      ],
    });
    return TestBed.inject(NotificationService);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  it('shows only an in-app toast when browser app is focused', () => {
    const service = setup();
    service.setTitleResolver((id) => (id === 's1' ? 'Alpha' : undefined));

    service.handleEvent({ type: 'turn/done', sessionId: 's1' });

    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.title).toBe('Alpha');
    expect(MockBrowserNotification.instances).toHaveLength(0);
  });

  it('shows only a browser OS notification when app is unfocused (blur or hidden)', () => {
    const service = setup();
    service.setTitleResolver((id) => (id === 's1' ? 'Alpha' : undefined));
    hasFocusValue = false;

    service.handleEvent({ type: 'turn/done', sessionId: 's1' });

    expect(service.toasts()).toHaveLength(0);
    expect(MockBrowserNotification.instances).toHaveLength(1);
    expect(MockBrowserNotification.instances[0]?.options?.tag).toBe(
      'morse-active',
    );

    // Returning focus closes the OS notification cleanly.
    hasFocusValue = true;
    window.dispatchEvent(new Event('focus'));
    expect(MockBrowserNotification.instances[0]?.closed).toBe(true);
  });

  it('falls back to in-app toast when unfocused without OS notification permission', () => {
    const service = setup();
    MockBrowserNotification.permission = 'denied';
    hiddenValue = true;

    service.handleEvent({ type: 'turn/done', sessionId: 's1' });

    expect(MockBrowserNotification.instances).toHaveLength(0);
    expect(service.toasts()).toHaveLength(1);
  });

  it('shows strictly one toast at a time and queues extra sticky interactions', () => {
    const service = setup();
    service.setTitleResolver((id) => `Session ${id}`);

    service.handleEvent({ type: 'turn/done', sessionId: '1' });
    service.handleEvent({ type: 'turn/done', sessionId: '2' });

    // Second transient toast replaces the first cleanly.
    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.sessionId).toBe('2');
    expect(service.queuedCount()).toBe(0);

    // Two sticky interactions: only the newest is visible, second is queued.
    service.handleEvent({
      type: 'interaction/requested',
      interaction: {
        id: 'i1',
        sessionId: '1',
        kind: 'permission',
        title: 'Approve command 1',
        createdAt: '2026-12-17T00:00:00.000Z',
      },
    });
    service.handleEvent({
      type: 'interaction/requested',
      interaction: {
        id: 'i2',
        sessionId: '2',
        kind: 'permission',
        title: 'Approve command 2',
        createdAt: '2026-12-17T00:00:01.000Z',
      },
    });

    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.id).toBe('interaction:i2');
    expect(service.queuedCount()).toBe(1);

    // Resolving the active sticky toast reveals the queued one.
    service.handleEvent({
      type: 'interaction/resolved',
      sessionId: '2',
      interactionId: 'i2',
    });

    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.id).toBe('interaction:i1');
    expect(service.queuedCount()).toBe(0);
  });

  it('coalesces failed queue pause right after turn/error', () => {
    const service = setup();
    service.setTitleResolver(() => 'Build');

    service.handleEvent({
      type: 'turn/error',
      sessionId: 's1',
      message: 'Rate limited',
    });
    service.handleEvent({
      type: 'session/queue',
      state: { sessionId: 's1', queue: [], paused: 'failed' },
    });

    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.kind).toBe('error');
    expect(service.activeToast()?.message).toBe('Rate limited');
  });

  it('defers global stream routing to the host inside VS Code', () => {
    const service = setup({ isVsCode: true });

    service.handleEvent({ type: 'turn/done', sessionId: 's1' });
    expect(service.toasts()).toHaveLength(0);
    expect(MockBrowserNotification.instances).toHaveLength(0);

    service.presentHostNotification({
      id: 'completed:s1:1',
      kind: 'completed',
      sessionId: 's1',
      title: 'Alpha',
      message: 'Turn completed',
      sticky: false,
    });
    expect(service.toasts()).toHaveLength(1);
    expect(service.activeToast()?.title).toBe('Alpha');
    expect(MockBrowserNotification.instances).toHaveLength(0);
  });

  it('updates document title with unread count when unfocused and resets on focus', () => {
    document.title = 'Morse';
    const service = setup();
    hasFocusValue = false;

    service.handleEvent({ type: 'turn/done', sessionId: 's1' });
    expect(service.unreadCount()).toBe(1);
    expect(document.title).toBe('(1) Morse');

    service.handleEvent({ type: 'turn/done', sessionId: 's2' });
    expect(service.unreadCount()).toBe(2);
    expect(document.title).toBe('(2) Morse');

    hasFocusValue = true;
    window.dispatchEvent(new Event('focus'));
    expect(service.unreadCount()).toBe(0);
    expect(document.title).toBe('Morse');
  });

  it('requests browser permission explicitly and hides banner once granted', async () => {
    const service = setup();
    MockBrowserNotification.permission = 'default';
    MockBrowserNotification.requestPermission.mockResolvedValueOnce('granted');
    service.syncPermissionState();

    expect(service.shouldShowPermissionBanner()).toBe(true);
    const result = await service.requestBrowserPermission();
    expect(result).toBe('granted');
    expect(service.permission()).toBe('granted');
    expect(service.shouldShowPermissionBanner()).toBe(false);
  });
});
