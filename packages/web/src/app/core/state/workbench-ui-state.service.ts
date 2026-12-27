import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { TabUiLayoutState, WorkbenchUiState } from '@morse/protocol';
import { UiStateApiService } from '@core/api/ui-state-api.service';

const SAVE_DEBOUNCE_MS = 250;

/**
 * Coordinates server-side persistence of Morse's workbench UI state
 * (`~/.morse/ui-state.json`) and per-tab layout memory (right sidebar,
 * Git Log drawer, and drawer tab per open tab).
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchUiStateService {
  private readonly api = inject(UiStateApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly tabStates = signal<Record<string, TabUiLayoutState>>({});
  readonly ready = signal(false);

  private pendingState: WorkbenchUiState | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      const onUnload = () => this.flushNow();
      window.addEventListener('pagehide', onUnload);
      window.addEventListener('beforeunload', onUnload);
      this.destroyRef.onDestroy(() => {
        window.removeEventListener('pagehide', onUnload);
        window.removeEventListener('beforeunload', onUnload);
        if (this.saveTimer) {
          clearTimeout(this.saveTimer);
          this.saveTimer = null;
        }
      });
    }
  }

  async load(): Promise<WorkbenchUiState | null> {
    try {
      const loaded = await this.api.get();
      if (loaded?.tabStates) {
        this.tabStates.set({ ...loaded.tabStates });
      }
      return loaded;
    } catch {
      return null;
    }
  }

  getTabState(tabId: string | null | undefined): TabUiLayoutState | undefined {
    if (!tabId) return undefined;
    return this.tabStates()[tabId];
  }

  setTabState(tabId: string, state: TabUiLayoutState): void {
    if (!tabId) return;
    const prev = this.tabStates()[tabId];
    if (
      prev &&
      prev.rightPanel === state.rightPanel &&
      prev.gitLogOpen === state.gitLogOpen &&
      prev.gitDrawerTab === state.gitDrawerTab &&
      prev.activeChipId === state.activeChipId
    ) {
      return;
    }
    this.tabStates.update((current) => ({
      ...current,
      [tabId]: { ...prev, ...state },
    }));
  }

  deleteTabState(tabId: string): void {
    this.tabStates.update((current) => {
      if (!(tabId in current)) return current;
      const copy = { ...current };
      delete copy[tabId];
      return copy;
    });
  }

  clearAllTabStates(): void {
    this.tabStates.set({});
  }

  scheduleSave(state: WorkbenchUiState): void {
    if (!this.ready()) return;
    this.pendingState = state;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const toSave = this.pendingState;
      this.pendingState = null;
      if (toSave) {
        void this.api.save(toSave).catch(() => {});
      }
    }, SAVE_DEBOUNCE_MS);
  }

  flushNow(): void {
    if (!this.ready() || !this.pendingState) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const toSave = this.pendingState;
    this.pendingState = null;
    this.api.flushKeepalive(toSave);
  }
}
