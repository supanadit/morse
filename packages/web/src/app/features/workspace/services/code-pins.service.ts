import { Injectable, signal } from '@angular/core';
import {
  formatPinBlock,
  isCodeRangePin,
  planPinMerge,
  sortPins,
  type CodePin,
  type CodeRangePin,
  type PinRangeRequest,
} from '@features/workspace/utils/pin';

export interface AddPinOptions {
  /** Full file text used to re-slice exact, deduplicated content when merging. */
  readonly sourceText?: string;
}

const STANDALONE_SCOPE = '__standalone__';

function scopeKey(sessionId: string | undefined): string {
  return sessionId && sessionId.trim().length > 0
    ? sessionId
    : STANDALONE_SCOPE;
}

/**
 * Stores code ranges highlighted/pinned from the code viewer or diff view,
 * scoped per session/draft so switching sessions never leaks highlights or
 * notes across conversations.
 */
@Injectable({ providedIn: 'root' })
export class CodePinsService {
  private readonly items = signal<readonly CodePin[]>([]);
  private seq = 1;

  readonly pins = this.items.asReadonly();

  pinsForSession(sessionId: string | undefined): CodePin[] {
    const key = scopeKey(sessionId);
    return sortPins(this.items().filter((pin) => pin.sessionId === key));
  }

  pinsForFile(
    sessionId: string | undefined,
    cwd: string,
    path: string,
  ): CodeRangePin[] {
    const key = scopeKey(sessionId);
    return sortPins(
      this.items().filter(
        (pin): pin is CodeRangePin =>
          isCodeRangePin(pin) &&
          pin.sessionId === key &&
          pin.cwd === cwd &&
          pin.path === path,
      ),
    );
  }

  addPathPin(
    sessionId: string | undefined,
    cwd: string,
    path: string,
    kind: 'file' | 'dir',
  ): CodePin {
    const key = scopeKey(sessionId);
    const existing = this.items().find(
      (pin) =>
        pin.sessionId === key &&
        pin.cwd === cwd &&
        pin.path === path &&
        pin.kind === kind,
    );
    if (existing) {
      return existing;
    }
    const pin: CodePin = {
      id: `pin-${this.seq++}`,
      sessionId: key,
      cwd,
      path,
      kind,
    };
    this.items.update((prev) => [...prev, pin]);
    return pin;
  }

  addPin(
    sessionId: string | undefined,
    cwd: string,
    path: string,
    request: PinRangeRequest,
    options?: AddPinOptions,
  ): CodePin {
    const key = scopeKey(sessionId);
    const existing = this.items().filter(
      (pin): pin is CodeRangePin =>
        isCodeRangePin(pin) &&
        pin.sessionId === key &&
        pin.cwd === cwd &&
        pin.path === path,
    );
    const plan = planPinMerge(existing, request, options?.sourceText);

    if (plan.kind === 'covered') {
      return plan.colliding[0]!;
    }

    if (plan.kind === 'merge') {
      const removeIds = new Set(plan.colliding.map((pin) => pin.id));
      const mergedPin: CodePin = {
        id: plan.primaryId ?? `pin-${this.seq++}`,
        sessionId: key,
        cwd,
        path,
        startLine: plan.merged.startLine,
        ...(plan.merged.endLine !== undefined
          ? { endLine: plan.merged.endLine }
          : {}),
        ...(plan.merged.startColumn !== undefined
          ? { startColumn: plan.merged.startColumn }
          : {}),
        ...(plan.merged.endColumn !== undefined
          ? { endColumn: plan.merged.endColumn }
          : {}),
        ...(plan.merged.text !== undefined ? { text: plan.merged.text } : {}),
        ...(plan.note !== undefined ? { note: plan.note } : {}),
      };
      this.items.update((prev) => {
        const next: CodePin[] = [];
        let inserted = false;
        for (const pin of prev) {
          if (removeIds.has(pin.id)) {
            if (pin.id === mergedPin.id) {
              next.push(mergedPin);
              inserted = true;
            }
            continue;
          }
          next.push(pin);
        }
        if (!inserted) {
          next.push(mergedPin);
        }
        return next;
      });
      return mergedPin;
    }

    const pin: CodePin = {
      id: `pin-${this.seq++}`,
      sessionId: key,
      cwd,
      path,
      startLine: request.startLine,
      ...(request.endLine !== undefined ? { endLine: request.endLine } : {}),
      ...(request.startColumn !== undefined
        ? { startColumn: request.startColumn }
        : {}),
      ...(request.endColumn !== undefined
        ? { endColumn: request.endColumn }
        : {}),
      ...(request.text !== undefined ? { text: request.text } : {}),
    };
    this.items.update((prev) => [...prev, pin]);
    return pin;
  }

  updateNote(id: string, note: string): void {
    const trimmed = note.trim();
    this.items.update((prev) =>
      prev.map((pin) =>
        pin.id === id
          ? { ...pin, note: trimmed.length > 0 ? note : undefined }
          : pin,
      ),
    );
  }

  removePin(id: string): void {
    this.items.update((prev) => prev.filter((pin) => pin.id !== id));
  }

  clearSession(sessionId: string | undefined): void {
    const key = scopeKey(sessionId);
    this.items.update((prev) => prev.filter((pin) => pin.sessionId !== key));
  }

  rekeySession(fromSessionId: string, toSessionId: string): void {
    const fromKey = scopeKey(fromSessionId);
    const toKey = scopeKey(toSessionId);
    if (fromKey === toKey) return;
    this.items.update((prev) =>
      prev.map((pin) =>
        pin.sessionId === fromKey ? { ...pin, sessionId: toKey } : pin,
      ),
    );
  }

  /** Format one session's pins as Markdown context blocks appended to a prompt. */
  formatForPrompt(sessionId: string | undefined): string {
    const list = this.pinsForSession(sessionId);
    if (list.length === 0) return '';
    return list.map(formatPinBlock).join('\n\n');
  }
}
