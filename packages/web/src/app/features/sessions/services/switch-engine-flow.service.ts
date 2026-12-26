import { Injectable, inject, signal } from '@angular/core';
import type {
  SessionDetail,
  SessionHandoffTier,
  SwitchEngineContextMode,
} from '@morse/protocol';
import type { SwitchEngineModalState } from '@features/sessions/components/switch-engine-modal/switch-engine-modal';
import { extractApiErrorMessage } from '@core/utils/api-error';
import { SessionApiService } from '@core/api/session-api.service';

/**
 * Coordinates the prepare/draft/confirm lifecycle of the Switch Engine modal.
 */
@Injectable({ providedIn: 'root' })
export class SwitchEngineFlowService {
  private readonly api = inject(SessionApiService);

  readonly modal = signal<SwitchEngineModalState | null>(null);
  private prepareSeq = 0;

  open(sessionId: string, fromEngineId: string, targetEngineId: string): void {
    this.modal.set({
      sessionId,
      fromEngineId,
      targetEngineId,
      contextMode: 'auto',
      instructions: '',
      preparing: false,
      switching: false,
      prepared: null,
      summaryDraft: '',
      error: null,
    });
    void this.prepare();
  }

  close(): void {
    if (this.modal()?.switching) return;
    this.prepareSeq += 1;
    this.modal.set(null);
  }

  setContextMode(mode: SwitchEngineContextMode): void {
    const current = this.modal();
    if (!current || current.switching) return;
    this.modal.set({
      ...current,
      contextMode: mode,
      error: null,
    });
    void this.prepare();
  }

  setInstructions(value: string): void {
    this.modal.update((m) => (m ? { ...m, instructions: value } : null));
  }

  setSummaryDraft(value: string): void {
    this.modal.update((m) => (m ? { ...m, summaryDraft: value } : null));
  }

  async prepare(): Promise<void> {
    const current = this.modal();
    if (!current || current.switching) return;
    const seq = ++this.prepareSeq;
    this.modal.update((m) =>
      m ? { ...m, preparing: true, error: null } : null,
    );
    try {
      const prepared = await this.api.prepareSwitchEngine(current.sessionId, {
        targetEngineId: current.targetEngineId,
        contextMode: current.contextMode,
        ...(current.instructions.trim()
          ? { instructions: current.instructions.trim() }
          : {}),
      });
      if (this.prepareSeq !== seq) return;
      this.modal.update((m) =>
        m
          ? {
              ...m,
              preparing: false,
              prepared,
              summaryDraft: prepared.summary,
              error: null,
            }
          : null,
      );
    } catch (error) {
      if (this.prepareSeq !== seq) return;
      this.modal.update((m) =>
        m
          ? {
              ...m,
              preparing: false,
              error: extractApiErrorMessage(
                error,
                'Failed to prepare handoff summary',
              ),
            }
          : null,
      );
    }
  }

  async confirm(onSwitched: (session: SessionDetail) => void): Promise<void> {
    const modal = this.modal();
    if (!modal || modal.preparing || modal.switching) return;
    this.modal.update((m) =>
      m ? { ...m, switching: true, error: null } : null,
    );
    try {
      const tier: SessionHandoffTier =
        modal.contextMode === 'none' || !modal.summaryDraft.trim()
          ? 'none'
          : (modal.prepared?.tier ?? 'transcript-digest');
      const res = await this.api.switchEngine(modal.sessionId, {
        targetEngineId: modal.targetEngineId,
        summary: modal.summaryDraft,
        tier,
        ...(modal.prepared?.fallbackReason
          ? { fallbackReason: modal.prepared.fallbackReason }
          : {}),
      });
      this.modal.set(null);
      onSwitched(res.session);
    } catch (error) {
      this.modal.update((m) =>
        m
          ? {
              ...m,
              switching: false,
              error: extractApiErrorMessage(error, 'Failed to switch engine'),
            }
          : null,
      );
    }
  }
}
