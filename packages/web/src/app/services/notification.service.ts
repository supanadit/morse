import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import type {
  HostNotificationKind,
  HostNotificationPayload,
} from '@morse/protocol';
import type { GlobalSessionEvent } from './morse-api.service';
import { VsCodeBridgeService } from './vscode-bridge.service';

export type NotificationKind = HostNotificationKind;

export type MorseToast = HostNotificationPayload;

const AUTO_DISMISS_MS: Record<Exclude<NotificationKind, 'interaction'>, number> =
  {
    error: 8000,
    completed: 5000,
    queue: 8000,
    deleted: 5000,
    reconciled: 5000,
  };

const TURN_ERROR_QUEUE_COALESCE_MS = 1500;
const BROWSER_NOTIFICATION_TAG = 'morse-active';

@Injectable({ providedIn: 'root' })
export class NotificationService implements OnDestroy {
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly seenInteractions = new Set<string>();
  private readonly pausedQueues = new Set<string>();
  private readonly recentTurnErrors = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queue = signal<MorseToast[]>([]);
  private activeBrowserNotification: {
    id: string;
    notification: Notification;
  } | null = null;
  private titleResolver: ((sessionId: string) => string | undefined) | null =
    null;
  private nextSeq = 1;

  /** Called when the user activates a toast that references a session. */
  onOpenSession: ((sessionId: string) => void) | null = null;

  /** The single toast currently displayed in the UI, if any. */
  readonly activeToast = computed<MorseToast | null>(
    () => this.queue()[0] ?? null,
  );
  /** Number of additional sticky notifications waiting behind the active toast. */
  readonly queuedCount = computed<number>(() =>
    Math.max(0, this.queue().length - 1),
  );
  /** Single-element list exposed for the toast host component. */
  readonly toasts = computed<MorseToast[]>(() => {
    const active = this.activeToast();
    return active ? [active] : [];
  });
  readonly enabled = signal(true);

  private readonly requestBrowserPermission = (): void => {
    document.removeEventListener('pointerdown', this.requestBrowserPermission);
    document.removeEventListener('keydown', this.requestBrowserPermission);
    if (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'default'
    ) {
      void Notification.requestPermission();
    }
  };

  private readonly onFocusReturn = (): void => {
    if (this.isAppFocused()) {
      this.closeBrowserNotification();
    }
  };

  constructor() {
    if (!this.vscode.isVsCode && typeof window !== 'undefined') {
      document.addEventListener('pointerdown', this.requestBrowserPermission, {
        once: true,
      });
      document.addEventListener('keydown', this.requestBrowserPermission, {
        once: true,
      });
      window.addEventListener('focus', this.onFocusReturn);
      document.addEventListener('visibilitychange', this.onFocusReturn);
    }
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      document.removeEventListener(
        'pointerdown',
        this.requestBrowserPermission,
      );
      document.removeEventListener('keydown', this.requestBrowserPermission);
      window.removeEventListener('focus', this.onFocusReturn);
      document.removeEventListener('visibilitychange', this.onFocusReturn);
    }
    this.clearAll();
  }

  setEnabled(enabled: boolean): void {
    this.enabled.set(enabled);
    if (!enabled) {
      this.clearAll();
    }
  }

  setTitleResolver(resolver: (sessionId: string) => string | undefined): void {
    this.titleResolver = resolver;
  }

  /**
   * Presents an in-app toast routed explicitly by the VS Code extension host.
   * The host has already verified that VS Code is focused and this webview is
   * the single active surface for the notification.
   */
  presentHostNotification(toast: MorseToast): void {
    if (!this.enabled()) return;
    this.enqueueInApp(toast);
  }

  handleEvent(event: GlobalSessionEvent): void {
    // Inside VS Code, RuntimeNotifications in the extension host is the single
    // routing authority and pushes in-app toasts via `presentHostNotification`.
    if (!this.enabled() || this.vscode.isVsCode) return;

    switch (event.type) {
      case 'interaction/requested': {
        const interaction = event.interaction;
        if (this.seenInteractions.has(interaction.id)) return;
        this.seenInteractions.add(interaction.id);
        this.pushBrowserOrInApp({
          id: `interaction:${interaction.id}`,
          kind: 'interaction',
          sessionId: interaction.sessionId,
          title: interaction.title,
          ...(interaction.description
            ? { message: interaction.description }
            : {}),
          sticky: true,
        });
        break;
      }
      case 'interaction/resolved':
        this.seenInteractions.delete(event.interactionId);
        this.dismiss(`interaction:${event.interactionId}`);
        break;
      case 'turn/done': {
        const title = this.titleResolver?.(event.sessionId);
        this.pushBrowserOrInApp({
          id: `completed:${event.sessionId}:${this.nextSeq++}`,
          kind: 'completed',
          sessionId: event.sessionId,
          title: title ?? 'Turn completed',
          ...(title ? { message: 'Turn completed' } : {}),
          sticky: false,
        });
        break;
      }
      case 'turn/error': {
        this.recentTurnErrors.set(event.sessionId, Date.now());
        const title = this.titleResolver?.(event.sessionId);
        this.pushBrowserOrInApp({
          id: `error:${event.sessionId}:${this.nextSeq++}`,
          kind: 'error',
          sessionId: event.sessionId,
          title: title ?? 'Turn failed',
          message: event.message,
          sticky: false,
        });
        break;
      }
      case 'session/queue': {
        if (event.state.paused) {
          if (this.pausedQueues.has(event.state.sessionId)) return;
          this.pausedQueues.add(event.state.sessionId);
          if (event.state.paused === 'failed') {
            const lastErrorAt = this.recentTurnErrors.get(
              event.state.sessionId,
            );
            if (
              lastErrorAt !== undefined &&
              Date.now() - lastErrorAt < TURN_ERROR_QUEUE_COALESCE_MS
            ) {
              return;
            }
          }
          const title = this.titleResolver?.(event.state.sessionId);
          this.pushBrowserOrInApp({
            id: `queue:${event.state.sessionId}`,
            kind: 'queue',
            sessionId: event.state.sessionId,
            title: title ?? 'Queue paused',
            message:
              event.state.paused === 'failed'
                ? 'Prompt failed — queue paused'
                : 'Queue paused',
            sticky: false,
          });
        } else {
          this.pausedQueues.delete(event.state.sessionId);
          this.dismiss(`queue:${event.state.sessionId}`);
        }
        break;
      }
      case 'session/deleted': {
        this.pausedQueues.delete(event.id);
        this.recentTurnErrors.delete(event.id);
        this.dismiss(`queue:${event.id}`);
        const title = this.titleResolver?.(event.id);
        this.pushBrowserOrInApp({
          id: `deleted:${event.id}:${this.nextSeq++}`,
          kind: 'deleted',
          title: title ?? 'Session deleted',
          ...(title ? { message: 'Session deleted' } : {}),
          sticky: false,
        });
        break;
      }
      case 'sessions/reconciled':
        this.pushBrowserOrInApp({
          id: `reconciled:${this.nextSeq++}`,
          kind: 'reconciled',
          title: 'Sessions reconciled',
          sticky: false,
        });
        break;
      default:
        break;
    }
  }

  dismiss(id: string): void {
    this.clearTimer(id);
    if (this.activeBrowserNotification?.id === id) {
      this.closeBrowserNotification();
    }
    this.queue.update((list) => list.filter((t) => t.id !== id));
  }

  clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.seenInteractions.clear();
    this.pausedQueues.clear();
    this.recentTurnErrors.clear();
    this.closeBrowserNotification();
    this.queue.set([]);
  }

  open(toast: MorseToast): void {
    if (toast.sessionId && this.onOpenSession) {
      this.onOpenSession(toast.sessionId);
    }
    this.dismiss(toast.id);
  }

  private pushBrowserOrInApp(toast: MorseToast): void {
    const osEligible =
      toast.kind !== 'deleted' && toast.kind !== 'reconciled';
    if (!this.isAppFocused()) {
      if (osEligible && this.canUseBrowserNotification()) {
        // App is unfocused: surface via OS notification only (no duplicate in-app toast).
        this.notifyBrowser(toast);
      } else if (osEligible) {
        // Fallback when browser OS notifications aren't granted so important events aren't lost.
        this.enqueueInApp(toast);
      }
      return;
    }

    // App is focused: show in-app toast only (never OS notification).
    this.closeBrowserNotification();
    this.enqueueInApp(toast);
  }

  private enqueueInApp(toast: MorseToast): void {
    this.clearTimer(toast.id);
    this.queue.update((list) => {
      const preserved: MorseToast[] = [];
      for (const item of list) {
        if (item.id === toast.id) {
          continue;
        }
        // Keep only one transient toast at a time; preserve pending sticky
        // interactions behind the active toast so they resurface once it closes.
        if (!item.sticky) {
          this.clearTimer(item.id);
          continue;
        }
        preserved.push(item);
      }
      return [toast, ...preserved];
    });

    if (!toast.sticky) {
      const ttl =
        AUTO_DISMISS_MS[toast.kind as Exclude<NotificationKind, 'interaction'>];
      this.timers.set(
        toast.id,
        setTimeout(() => this.dismiss(toast.id), ttl),
      );
    }
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  private isAppFocused(): boolean {
    if (typeof document === 'undefined') {
      return true;
    }
    if (document.hidden) {
      return false;
    }
    if (typeof document.hasFocus === 'function') {
      return document.hasFocus();
    }
    return true;
  }

  private canUseBrowserNotification(): boolean {
    return (
      !this.vscode.isVsCode &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    );
  }

  private closeBrowserNotification(): void {
    const active = this.activeBrowserNotification;
    if (!active) {
      return;
    }
    this.activeBrowserNotification = null;
    try {
      active.notification.close();
    } catch {
      // Ignore close errors from browser Notification implementations
    }
  }

  private notifyBrowser(toast: MorseToast): void {
    if (!this.canUseBrowserNotification()) {
      return;
    }
    this.closeBrowserNotification();
    const label =
      toast.kind === 'interaction' ? 'Morse — action needed' : 'Morse';
    const body =
      toast.message && toast.message !== toast.title
        ? `${toast.title} — ${toast.message}`
        : toast.title;
    const notification = new Notification(label, {
      body,
      tag: BROWSER_NOTIFICATION_TAG,
      icon: '/favicon.ico',
    });
    this.activeBrowserNotification = { id: toast.id, notification };
    notification.onclose = () => {
      if (this.activeBrowserNotification?.notification === notification) {
        this.activeBrowserNotification = null;
      }
    };
    notification.onclick = () => {
      window.focus();
      this.closeBrowserNotification();
      this.open(toast);
    };
  }
}
