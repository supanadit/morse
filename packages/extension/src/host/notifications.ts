import * as vscode from 'vscode';
import type {
  HostNotificationPayload,
  PendingInteraction,
} from '@morse/protocol';
import type { MorseRuntime, RuntimeEvent } from '@morse/runtime';
import { sendOsNotification } from './os-notify';

export type WorkbenchSeverity = 'info' | 'warning' | 'error';

export interface RuntimeNotificationsOptions {
  runtime: Pick<MorseRuntime, 'sessions'>;
  /** Opens the session in an editor tab when the user activates a notification. */
  openSession: (sessionId: string, title?: string) => void;
  /**
   * Delivers an in-app toast to a single currently visible Morse webview.
   * Returns `true` if a visible webview accepted the notification, or `false`
   * if no Morse webview is currently visible.
   */
  deliverInApp?: (notification: HostNotificationPayload) => boolean;
  /** Dismisses a notification by id across any open Morse webviews. */
  dismissInApp?: (id: string) => void;
  /** Absolute path to the extension icon for OS-level notifications. */
  iconPath?: string;
  /** Override for testing whether the VS Code window has OS focus. */
  isWindowFocused?: () => boolean;
  /** Override for testing OS notification dispatch. */
  sendOs?: (title: string, message: string, iconPath?: string) => void;
  /** Override for testing VS Code workbench notification dispatch. */
  showWorkbench?: (
    severity: WorkbenchSeverity,
    message: string,
    sessionId?: string,
  ) => void;
  /** Override clock for testing coalescing windows. */
  now?: () => number;
}

const TURN_ERROR_QUEUE_COALESCE_MS = 1500;

/**
 * Single routing authority for Morse notifications inside VS Code.
 *
 * Every runtime event is delivered to **at most one** surface based on focus:
 *   1. VS Code window unfocused → native OS notification only.
 *   2. VS Code focused & a Morse webview is visible → in-app Morse toast in
 *      that single webview only.
 *   3. VS Code focused & no Morse webview is visible → VS Code workbench
 *      notification only.
 */
export class RuntimeNotifications implements vscode.Disposable {
  private readonly sessionTitles = new Map<string, string>();
  private readonly seenInteractions = new Set<string>();
  private readonly pausedQueues = new Set<string>();
  private readonly recentTurnErrors = new Map<string, number>();
  private readonly unsubscribe: () => void;
  private nextSeq = 1;
  private disposed = false;

  constructor(private readonly options: RuntimeNotificationsOptions) {
    this.unsubscribe = options.runtime.sessions.subscribeGlobalEvents(
      (event) => {
        try {
          this.handle(event);
        } catch {
          // Notifications must never break the runtime event loop
        }
      },
    );
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribe();
    this.seenInteractions.clear();
    this.pausedQueues.clear();
    this.recentTurnErrors.clear();
  }

  private handle(event: RuntimeEvent): void {
    switch (event.type) {
      case 'session/upsert': {
        const session = event.data as { id: string; title: string };
        this.sessionTitles.set(session.id, session.title);
        break;
      }
      case 'session/deleted': {
        const { id } = event.data as { id: string };
        const title = this.sessionTitles.get(id);
        this.sessionTitles.delete(id);
        this.pausedQueues.delete(id);
        this.recentTurnErrors.delete(id);
        this.options.dismissInApp?.(`queue:${id}`);
        this.present(
          {
            id: `deleted:${id}:${this.nextSeq++}`,
            kind: 'deleted',
            title: title ?? 'Session deleted',
            ...(title ? { message: 'Session deleted' } : {}),
            sticky: false,
          },
          { inAppOnly: true },
        );
        break;
      }
      case 'sessions/reconciled': {
        this.present(
          {
            id: `reconciled:${this.nextSeq++}`,
            kind: 'reconciled',
            title: 'Sessions reconciled',
            sticky: false,
          },
          { inAppOnly: true },
        );
        break;
      }
      case 'interaction/requested': {
        const interaction = event.data as PendingInteraction;
        if (this.seenInteractions.has(interaction.id)) {
          return;
        }
        this.seenInteractions.add(interaction.id);
        this.present({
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
      case 'interaction/resolved': {
        const { interactionId } = event.data as { interactionId: string };
        this.seenInteractions.delete(interactionId);
        this.options.dismissInApp?.(`interaction:${interactionId}`);
        break;
      }
      case 'turn/done': {
        const { sessionId } = event.data as { sessionId: string };
        const title = this.sessionTitles.get(sessionId);
        this.present({
          id: `completed:${sessionId}:${this.nextSeq++}`,
          kind: 'completed',
          sessionId,
          title: title ?? 'Turn completed',
          ...(title ? { message: 'Turn completed' } : {}),
          sticky: false,
        });
        break;
      }
      case 'turn/error': {
        const { sessionId, message } = event.data as {
          sessionId: string;
          message: string;
        };
        this.recentTurnErrors.set(sessionId, this.now());
        const title = this.sessionTitles.get(sessionId);
        this.present({
          id: `error:${sessionId}:${this.nextSeq++}`,
          kind: 'error',
          sessionId,
          title: title ?? 'Turn failed',
          message,
          sticky: false,
        });
        break;
      }
      case 'session/queue': {
        const state = event.data as {
          sessionId: string;
          paused?: 'stopped' | 'failed';
        };
        if (state.paused) {
          if (this.pausedQueues.has(state.sessionId)) {
            return;
          }
          this.pausedQueues.add(state.sessionId);
          // A failed prompt emits `turn/error` immediately followed by
          // `session/queue` (paused: 'failed') — avoid firing two notifications
          // for the same failure.
          if (state.paused === 'failed') {
            const lastErrorAt = this.recentTurnErrors.get(state.sessionId);
            if (
              lastErrorAt !== undefined &&
              this.now() - lastErrorAt < TURN_ERROR_QUEUE_COALESCE_MS
            ) {
              return;
            }
          }
          const title = this.sessionTitles.get(state.sessionId);
          this.present({
            id: `queue:${state.sessionId}`,
            kind: 'queue',
            sessionId: state.sessionId,
            title: title ?? 'Queue paused',
            message:
              state.paused === 'failed'
                ? 'Prompt failed — queue paused'
                : 'Queue paused',
            sticky: false,
          });
        } else {
          this.pausedQueues.delete(state.sessionId);
          this.options.dismissInApp?.(`queue:${state.sessionId}`);
        }
        break;
      }
      default:
        break;
    }
  }

  private present(
    notification: HostNotificationPayload,
    options?: { inAppOnly?: boolean },
  ): void {
    const focused = this.isWindowFocused();
    if (!focused) {
      if (options?.inAppOnly) {
        return;
      }
      const osTitle =
        notification.kind === 'interaction'
          ? 'Morse — action needed'
          : 'Morse';
      const osBody = formatExternalBody(notification);
      this.dispatchOs(osTitle, osBody);
      return;
    }

    if (this.options.deliverInApp?.(notification)) {
      return;
    }

    if (options?.inAppOnly) {
      return;
    }

    const severity: WorkbenchSeverity =
      notification.kind === 'error'
        ? 'error'
        : notification.kind === 'queue'
          ? 'warning'
          : 'info';
    this.dispatchWorkbench(
      severity,
      formatExternalBody(notification),
      notification.sessionId,
    );
  }

  private isWindowFocused(): boolean {
    return this.options.isWindowFocused
      ? this.options.isWindowFocused()
      : vscode.window.state.focused;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private dispatchOs(title: string, body: string): void {
    if (this.options.sendOs) {
      this.options.sendOs(title, body, this.options.iconPath);
      return;
    }
    sendOsNotification(title, body, {
      iconPath: this.options.iconPath,
    });
  }

  private dispatchWorkbench(
    severity: WorkbenchSeverity,
    body: string,
    sessionId?: string,
  ): void {
    if (this.options.showWorkbench) {
      this.options.showWorkbench(severity, body, sessionId);
      return;
    }
    const show =
      severity === 'error'
        ? vscode.window.showErrorMessage
        : severity === 'warning'
          ? vscode.window.showWarningMessage
          : vscode.window.showInformationMessage;
    const promise = sessionId
      ? show(`Morse: ${body}`, 'Open')
      : show(`Morse: ${body}`);
    void promise.then((choice) => {
      if (choice === 'Open' && sessionId) {
        const title = this.sessionTitles.get(sessionId);
        this.options.openSession(sessionId, title);
      }
    });
  }
}

function formatExternalBody(notification: HostNotificationPayload): string {
  if (!notification.message) {
    return notification.title;
  }
  if (notification.kind === 'interaction') {
    return `${notification.title}\n\n${notification.message}`;
  }
  if (notification.title === notification.message) {
    return notification.title;
  }
  return `${notification.title} — ${notification.message}`;
}
