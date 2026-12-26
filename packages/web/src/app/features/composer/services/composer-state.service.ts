import { Injectable } from '@angular/core';
import type { PromptAttachment } from '@morse/protocol';

export interface SessionComposerDraft {
  readonly text: string;
  readonly attachments: PromptAttachment[];
}

export interface SessionComposerControls {
  readonly engineId?: string;
  readonly modelId?: string;
  readonly modeId?: string;
  readonly thinkingLevel?: string;
}

interface StoredDraftEntry {
  text: string;
  attachments: PromptAttachment[];
  updatedAt: number;
}

interface StoredControlsEntry extends SessionComposerControls {
  updatedAt: number;
}

const STORAGE_DRAFTS_KEY = 'morse.v2.composerDrafts';
const STORAGE_CONTROLS_KEY = 'morse.v2.composerControls';
const MAX_STORED_DRAFTS = 80;
const MAX_STORED_CONTROLS = 200;
const MAX_INLINE_DATAURL_CHARS = 250_000;
const MAX_SERIALIZED_DRAFT_CHARS = 1_500_000;

export const FRESH_COMPOSER_SCOPE = '__fresh__';

/**
 * Isolated, localStorage-persisted store for per-session composer drafts
 * (text + attachments) and per-session dropdown selections (engine, mode/plan,
 * model, thinking level). Prevents cross-tab leaks and preserves state across
 * tab switches, tab closes, and browser refreshes.
 */
@Injectable({ providedIn: 'root' })
export class ComposerStateService {
  private readonly drafts = new Map<string, StoredDraftEntry>();
  private readonly controls = new Map<string, StoredControlsEntry>();

  constructor() {
    this.hydrate();
  }

  scopeKey(sessionId: string | null | undefined): string {
    const trimmed = sessionId?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : FRESH_COMPOSER_SCOPE;
  }

  getDraft(sessionId: string | null | undefined): SessionComposerDraft {
    const entry = this.drafts.get(this.scopeKey(sessionId));
    if (!entry) {
      return { text: '', attachments: [] };
    }
    return {
      text: entry.text,
      attachments: entry.attachments.map((att) => ({ ...att })),
    };
  }

  setDraft(
    sessionId: string | null | undefined,
    text: string,
    attachments: readonly PromptAttachment[],
  ): void {
    const key = this.scopeKey(sessionId);
    if (text.length === 0 && attachments.length === 0) {
      if (this.drafts.delete(key)) {
        this.persistDrafts();
      }
      return;
    }
    this.drafts.set(key, {
      text,
      attachments: attachments.map((att) => ({ ...att })),
      updatedAt: Date.now(),
    });
    this.trimMap(this.drafts, MAX_STORED_DRAFTS);
    this.persistDrafts();
  }

  clearDraft(sessionId: string | null | undefined): void {
    const key = this.scopeKey(sessionId);
    if (this.drafts.delete(key)) {
      this.persistDrafts();
    }
  }

  getControls(
    sessionId: string | null | undefined,
  ): SessionComposerControls | undefined {
    const entry = this.controls.get(this.scopeKey(sessionId));
    if (!entry) return undefined;
    const out: SessionComposerControls = {
      ...(entry.engineId ? { engineId: entry.engineId } : {}),
      ...(entry.modelId ? { modelId: entry.modelId } : {}),
      ...(entry.modeId ? { modeId: entry.modeId } : {}),
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
    };
    return out;
  }

  patchControls(
    sessionId: string | null | undefined,
    patch: Partial<SessionComposerControls>,
  ): void {
    const key = this.scopeKey(sessionId);
    const prev = this.controls.get(key);
    const next: StoredControlsEntry = {
      ...(prev ?? {}),
      ...patch,
      updatedAt: Date.now(),
    };
    if (!next.engineId) delete (next as { engineId?: string }).engineId;
    if (!next.modelId) delete (next as { modelId?: string }).modelId;
    if (!next.modeId) delete (next as { modeId?: string }).modeId;
    if (!next.thinkingLevel) {
      delete (next as { thinkingLevel?: string }).thinkingLevel;
    }

    if (
      !next.engineId &&
      !next.modelId &&
      !next.modeId &&
      !next.thinkingLevel
    ) {
      if (this.controls.delete(key)) {
        this.persistControls();
      }
      return;
    }

    this.controls.set(key, next);
    this.trimMap(this.controls, MAX_STORED_CONTROLS);
    this.persistControls();
  }

  /** Replace all stored controls for `sessionId` (e.g. when switching engine in a draft). */
  replaceControls(
    sessionId: string | null | undefined,
    nextControls: SessionComposerControls,
  ): void {
    const key = this.scopeKey(sessionId);
    this.controls.delete(key);
    this.patchControls(key, nextControls);
  }

  /** Move draft and dropdown preferences when a draft tab becomes a real session. */
  rekeySession(fromId: string, toId: string): void {
    if (!fromId || !toId || fromId === toId) return;
    const fromKey = this.scopeKey(fromId);
    const toKey = this.scopeKey(toId);

    const draft = this.drafts.get(fromKey);
    if (draft) {
      this.drafts.delete(fromKey);
      if (!this.drafts.has(toKey)) {
        this.drafts.set(toKey, { ...draft, updatedAt: Date.now() });
      }
      this.persistDrafts();
    }

    const ctrl = this.controls.get(fromKey);
    if (ctrl) {
      this.controls.delete(fromKey);
      this.controls.set(toKey, { ...ctrl, updatedAt: Date.now() });
      this.persistControls();
    }
  }

  /** Permanently discard draft and dropdown preferences for a deleted session/draft. */
  deleteSession(sessionId: string | null | undefined): void {
    if (!sessionId) return;
    const key = this.scopeKey(sessionId);
    let changedDrafts = false;
    let changedControls = false;
    if (this.drafts.delete(key)) changedDrafts = true;
    if (this.controls.delete(key)) changedControls = true;
    if (changedDrafts) this.persistDrafts();
    if (changedControls) this.persistControls();
  }

  private hydrate(): void {
    try {
      const rawDrafts = globalThis.localStorage?.getItem(STORAGE_DRAFTS_KEY);
      if (rawDrafts) {
        const parsed = JSON.parse(rawDrafts) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, val] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (!val || typeof val !== 'object') continue;
            const rec = val as Record<string, unknown>;
            const text = typeof rec['text'] === 'string' ? rec['text'] : '';
            const attachments = Array.isArray(rec['attachments'])
              ? (rec['attachments'].filter(isValidAttachment) as PromptAttachment[])
              : [];
            const updatedAt =
              typeof rec['updatedAt'] === 'number' ? rec['updatedAt'] : 0;
            if (text.length > 0 || attachments.length > 0) {
              this.drafts.set(key, { text, attachments, updatedAt });
            }
          }
        }
      }
    } catch {
      // Ignore corrupt or inaccessible localStorage
    }

    try {
      const rawControls =
        globalThis.localStorage?.getItem(STORAGE_CONTROLS_KEY);
      if (rawControls) {
        const parsed = JSON.parse(rawControls) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, val] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (!val || typeof val !== 'object') continue;
            const rec = val as Record<string, unknown>;
            const entry: StoredControlsEntry = {
              ...(typeof rec['engineId'] === 'string' && rec['engineId']
                ? { engineId: rec['engineId'] }
                : {}),
              ...(typeof rec['modelId'] === 'string' && rec['modelId']
                ? { modelId: rec['modelId'] }
                : {}),
              ...(typeof rec['modeId'] === 'string' && rec['modeId']
                ? { modeId: rec['modeId'] }
                : {}),
              ...(typeof rec['thinkingLevel'] === 'string' &&
              rec['thinkingLevel']
                ? { thinkingLevel: rec['thinkingLevel'] }
                : {}),
              updatedAt:
                typeof rec['updatedAt'] === 'number' ? rec['updatedAt'] : 0,
            };
            if (
              entry.engineId ||
              entry.modelId ||
              entry.modeId ||
              entry.thinkingLevel
            ) {
              this.controls.set(key, entry);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt or inaccessible localStorage
    }
  }

  private trimMap<T extends { updatedAt: number }>(
    map: Map<string, T>,
    max: number,
  ): void {
    if (map.size <= max) return;
    const entries = [...map.entries()].sort(
      (a, b) => a[1].updatedAt - b[1].updatedAt,
    );
    const excess = entries.length - max;
    for (let i = 0; i < excess; i += 1) {
      map.delete(entries[i]![0]);
    }
  }

  private persistDrafts(): void {
    try {
      const serialize = (stripHeavyDataUrls: boolean): string => {
        const obj: Record<string, StoredDraftEntry> = {};
        for (const [key, entry] of this.drafts) {
          const attachments = entry.attachments
            .map((att): PromptAttachment => {
              if (
                stripHeavyDataUrls &&
                att.dataUrl &&
                att.dataUrl.length > MAX_INLINE_DATAURL_CHARS
              ) {
                const { dataUrl: _dropped, ...rest } = att;
                return rest;
              }
              return att;
            })
            .filter(
              (att) => Boolean(att.textContent) || Boolean(att.dataUrl),
            );
          if (entry.text.length === 0 && attachments.length === 0) continue;
          obj[key] = {
            text: entry.text,
            attachments,
            updatedAt: entry.updatedAt,
          };
        }
        return JSON.stringify(obj);
      };

      let payload = serialize(false);
      if (payload.length > MAX_SERIALIZED_DRAFT_CHARS) {
        payload = serialize(true);
      }
      try {
        globalThis.localStorage?.setItem(STORAGE_DRAFTS_KEY, payload);
      } catch {
        // Fallback when localStorage quota is tight: persist text-only drafts.
        const textOnly: Record<string, StoredDraftEntry> = {};
        for (const [key, entry] of this.drafts) {
          if (entry.text.length > 0) {
            textOnly[key] = {
              text: entry.text,
              attachments: [],
              updatedAt: entry.updatedAt,
            };
          }
        }
        globalThis.localStorage?.setItem(
          STORAGE_DRAFTS_KEY,
          JSON.stringify(textOnly),
        );
      }
    } catch {
      // Ignore storage errors
    }
  }

  private persistControls(): void {
    try {
      const obj: Record<string, StoredControlsEntry> = {};
      for (const [key, entry] of this.controls) {
        obj[key] = entry;
      }
      globalThis.localStorage?.setItem(
        STORAGE_CONTROLS_KEY,
        JSON.stringify(obj),
      );
    } catch {
      // Ignore storage errors
    }
  }
}

function isValidAttachment(value: unknown): value is PromptAttachment {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec['id'] === 'string' &&
    typeof rec['name'] === 'string' &&
    typeof rec['mimeType'] === 'string' &&
    typeof rec['size'] === 'number'
  );
}
