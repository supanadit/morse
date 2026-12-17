import * as assert from 'assert';
import type { HostNotificationPayload } from '@morse/protocol';
import type { RuntimeEvent } from '@morse/runtime';
import {
  RuntimeNotifications,
  type WorkbenchSeverity,
} from '../host/notifications';

function createHarness(initial: {
  focused: boolean;
  inAppVisible: boolean;
  now?: number;
}) {
  let listener: ((event: RuntimeEvent) => void) | undefined;
  let focused = initial.focused;
  let inAppVisible = initial.inAppVisible;
  let currentNow = initial.now ?? 1000;

  const inAppDelivered: HostNotificationPayload[] = [];
  const inAppDismissed: string[] = [];
  const workbenchShown: Array<{
    severity: WorkbenchSeverity;
    message: string;
    sessionId?: string;
  }> = [];
  const osSent: Array<{ title: string; message: string }> = [];

  const notifications = new RuntimeNotifications({
    runtime: {
      sessions: {
        subscribeGlobalEvents: (cb: (event: RuntimeEvent) => void) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
      } as never,
    },
    openSession: () => {},
    deliverInApp: (payload) => {
      if (!inAppVisible) {
        return false;
      }
      inAppDelivered.push(payload);
      return true;
    },
    dismissInApp: (id) => {
      inAppDismissed.push(id);
    },
    isWindowFocused: () => focused,
    sendOs: (title, message) => {
      osSent.push({ title, message });
    },
    showWorkbench: (severity, message, sessionId) => {
      workbenchShown.push({ severity, message, sessionId });
    },
    now: () => currentNow,
  });

  return {
    notifications,
    inAppDelivered,
    inAppDismissed,
    workbenchShown,
    osSent,
    setFocused(next: boolean) {
      focused = next;
    },
    setInAppVisible(next: boolean) {
      inAppVisible = next;
    },
    advanceTime(ms: number) {
      currentNow += ms;
    },
    emit(event: RuntimeEvent) {
      listener?.(event);
    },
  };
}

suite('RuntimeNotifications single-channel routing', () => {
  test('routes only to OS notification when VS Code window is unfocused', () => {
    const h = createHarness({ focused: false, inAppVisible: true });
    h.emit({ type: 'session/upsert', data: { id: 's1', title: 'Alpha' } });
    h.emit({ type: 'turn/done', data: { sessionId: 's1' } });

    assert.strictEqual(h.osSent.length, 1);
    assert.strictEqual(h.inAppDelivered.length, 0);
    assert.strictEqual(h.workbenchShown.length, 0);
    h.notifications.dispose();
  });

  test('routes only to Morse webview toast when focused and webview is visible', () => {
    const h = createHarness({ focused: true, inAppVisible: true });
    h.emit({ type: 'session/upsert', data: { id: 's1', title: 'Alpha' } });
    h.emit({ type: 'turn/done', data: { sessionId: 's1' } });

    assert.strictEqual(h.inAppDelivered.length, 1);
    assert.strictEqual(h.inAppDelivered[0]?.title, 'Alpha');
    assert.strictEqual(h.workbenchShown.length, 0);
    assert.strictEqual(h.osSent.length, 0);
    h.notifications.dispose();
  });

  test('routes only to VS Code workbench notification when focused and Morse webview is hidden', () => {
    const h = createHarness({ focused: true, inAppVisible: false });
    h.emit({ type: 'session/upsert', data: { id: 's1', title: 'Alpha' } });
    h.emit({ type: 'turn/done', data: { sessionId: 's1' } });

    assert.strictEqual(h.workbenchShown.length, 1);
    assert.strictEqual(h.workbenchShown[0]?.severity, 'info');
    assert.strictEqual(h.inAppDelivered.length, 0);
    assert.strictEqual(h.osSent.length, 0);
    h.notifications.dispose();
  });

  test('coalesces failed queue pause immediately after turn/error', () => {
    const h = createHarness({ focused: true, inAppVisible: true });
    h.emit({ type: 'session/upsert', data: { id: 's1', title: 'Alpha' } });
    h.emit({
      type: 'turn/error',
      data: { sessionId: 's1', message: 'Boom' },
    });
    h.emit({
      type: 'session/queue',
      data: { sessionId: 's1', paused: 'failed' },
    });

    assert.strictEqual(h.inAppDelivered.length, 1);
    assert.strictEqual(h.inAppDelivered[0]?.kind, 'error');
    h.notifications.dispose();
  });

  test('dismisses sticky interaction toast when resolved', () => {
    const h = createHarness({ focused: true, inAppVisible: true });
    h.emit({
      type: 'interaction/requested',
      data: {
        id: 'req-1',
        sessionId: 's1',
        kind: 'permission',
        title: 'Run tests?',
        createdAt: '2026-12-17T00:00:00.000Z',
      },
    });
    h.emit({
      type: 'interaction/resolved',
      data: { sessionId: 's1', interactionId: 'req-1' },
    });

    assert.strictEqual(h.inAppDelivered.length, 1);
    assert.deepStrictEqual(h.inAppDismissed, ['interaction:req-1']);
    h.notifications.dispose();
  });

  test('never sends OS or workbench notifications for in-app-only status events', () => {
    const h = createHarness({ focused: false, inAppVisible: false });
    h.emit({ type: 'sessions/reconciled', data: {} });
    h.setFocused(true);
    h.emit({ type: 'sessions/reconciled', data: {} });

    assert.strictEqual(h.osSent.length, 0);
    assert.strictEqual(h.workbenchShown.length, 0);
    assert.strictEqual(h.inAppDelivered.length, 0);
    h.notifications.dispose();
  });
});
