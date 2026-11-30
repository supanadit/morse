import { Injectable, signal } from '@angular/core';
import { readFlag, storeFlag } from './browser-storage';

/**
 * When a finished run should say so:
 *
 * - `away` (default): only when the panel is hidden or unfocused — the answer is
 *   already on screen otherwise, so a ping is noise;
 * - `always`: every time, even while the reader is watching.
 */
export type NotificationMode = 'away' | 'always';

/**
 * Where the choice is remembered. A webview or a browser with storage disabled
 * simply forgets it — the toggle still works for the session.
 */
const ENABLED_KEY = 'morse.notifications.enabled';
const MODE_KEY = 'morse.notifications.mode';
const SOUND_KEY = 'morse.notifications.sound';
/** The "notifications are off" nudge was answered, so it stops asking. */
const BANNER_KEY = 'morse.notifications.banner';

function isMode(value: unknown): value is NotificationMode {
  return value === 'away' || value === 'always';
}

function readMode(): NotificationMode {
  try {
    const raw = globalThis.localStorage?.getItem(MODE_KEY);
    return isMode(raw) ? raw : 'away';
  } catch {
    return 'away';
  }
}

/**
 * Whether a finished run is announced, and how eagerly. A per-user preference
 * kept on the host with the read marks, so every device shares one answer:
 * turning notifications on (or off) on a phone applies on the desktop too.
 * `localStorage` stays as the offline fallback.
 *
 * Off by default, so the first visit shows the one-time nudge (`banner`) rather
 * than guessing: a browser that pops its permission prompt unbidden, or a VS Code
 * user who never wanted a toast, is worse than asking once.
 */
export interface NotificationPrefsData {
  enabled: boolean;
  mode: NotificationMode;
  sound: boolean;
}

@Injectable({ providedIn: 'root' })
export class NotificationPrefs {
  private readonly enabledSignal = signal(readFlag(ENABLED_KEY, false));
  readonly enabled = this.enabledSignal.asReadonly();
  private readonly modeSignal = signal<NotificationMode>(readMode());
  readonly mode = this.modeSignal.asReadonly();
  /**
   * Whether a finished run also chimes. On by default: a reader who turned the
   * notification on wants to hear it, and the sound can be silenced on its own
   * for a panel they are watching but not reading.
   */
  private readonly soundSignal = signal(readFlag(SOUND_KEY, true));
  readonly sound = this.soundSignal.asReadonly();
  private readonly bannerSignal = signal(readFlag(BANNER_KEY, false));
  /** The nudge was turned on or dismissed, so it never asks again. */
  readonly bannerDismissed = this.bannerSignal.asReadonly();

  /** Turns notifications on or off. Any explicit choice also retires the nudge. */
  setEnabled(enabled: boolean): void {
    this.enabledSignal.set(enabled);
    storeFlag(ENABLED_KEY, enabled);
    this.dismissBanner();
  }

  enable(): void {
    this.setEnabled(true);
  }

  disable(): void {
    this.setEnabled(false);
  }

  toggle(): void {
    this.setEnabled(!this.enabledSignal());
  }

  setMode(mode: NotificationMode): void {
    this.modeSignal.set(mode);
    try {
      globalThis.localStorage?.setItem(MODE_KEY, mode);
    } catch {
      // As above.
    }
  }

  /** `away` and `always` are the only two, so a toggle is the whole choice. */
  toggleMode(): void {
    this.setMode(this.modeSignal() === 'away' ? 'always' : 'away');
  }

  /** Turns the completion chime on or off, independently of the notification. */
  setSound(sound: boolean): void {
    this.soundSignal.set(sound);
    storeFlag(SOUND_KEY, sound);
  }

  toggleSound(): void {
    this.setSound(!this.soundSignal());
  }

  /** The per-user share of the prefs, stored on the host with the read marks. */
  snapshot(): NotificationPrefsData {
    return { enabled: this.enabledSignal(), mode: this.modeSignal(), sound: this.soundSignal() };
  }

  /** Adopts another device's prefs; localStorage stays as the offline fallback. */
  restore(data: Partial<NotificationPrefsData> | undefined): void {
    if (data === undefined) return;
    if (typeof data.enabled === 'boolean') this.setEnabled(data.enabled);
    if (isMode(data.mode)) this.setMode(data.mode);
    if (typeof data.sound === 'boolean') this.setSound(data.sound);
  }

  dismissBanner(): void {
    this.bannerSignal.set(true);
    storeFlag(BANNER_KEY, true);
  }
}
