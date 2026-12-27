import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  CreateShellTerminalRequest,
  TerminalCapabilities,
  TerminalSessionInfo,
} from '@morse/protocol';
import { TerminalApiService } from '@core/api/terminal-api.service';
import { extractApiErrorMessage } from '@core/utils/api-error';

/**
 * Signal store for persistent workbench shell terminals owned by the Morse
 * daemon. Terminals survive browser refreshes, tab closes, and browser
 * restarts until explicitly closed or `morse stop`.
 */
@Injectable({ providedIn: 'root' })
export class TerminalWorkbenchService {
  private readonly api = inject(TerminalApiService);

  readonly capabilities = signal<TerminalCapabilities | null>(null);
  readonly loaded = signal(false);
  readonly creating = signal(false);
  readonly error = signal<string | null>(null);
  readonly terminals = signal<TerminalSessionInfo[]>([]);
  readonly activeTerminalId = signal<string | null>(null);
  readonly restartTokens = signal<Record<string, number>>({});
  readonly clearTokens = signal<Record<string, number>>({});

  private preferredCols?: number;
  private preferredRows?: number;

  readonly available = computed(() => this.capabilities()?.available ?? false);
  readonly shells = computed(() => this.capabilities()?.shells ?? []);
  readonly runningCount = computed(
    () => this.terminals().filter((t) => t.status === 'running').length,
  );
  readonly totalCount = computed(() => this.terminals().length);
  readonly activeTerminal = computed(() => {
    const id = this.activeTerminalId();
    const list = this.terminals();
    if (!list.length) return null;
    return list.find((t) => t.id === id) ?? list[0] ?? null;
  });

  private loadPromise: Promise<void> | null = null;

  async load(preferredActiveId?: string | null): Promise<void> {
    if (this.loadPromise) {
      await this.loadPromise;
      this.applyPreferredActive(preferredActiveId);
      return;
    }
    this.loadPromise = (async () => {
      try {
        const [caps, list] = await Promise.all([
          this.api.getCapabilities(),
          this.api.listTerminals('shell'),
        ]);
        this.capabilities.set(caps);
        this.terminals.set(list);
        this.loaded.set(true);
        this.error.set(null);
        this.applyPreferredActive(preferredActiveId);
      } catch (err) {
        this.loaded.set(true);
        this.error.set(extractApiErrorMessage(err, 'Failed to load terminals.'));
      } finally {
        this.loadPromise = null;
      }
    })();
    await this.loadPromise;
  }

  async refresh(): Promise<void> {
    try {
      const list = await this.api.listTerminals('shell');
      this.terminals.set(list);
      const current = this.activeTerminalId();
      if (!current || !list.some((t) => t.id === current)) {
        this.activeTerminalId.set(list[0]?.id ?? null);
      }
    } catch {
      // Keep current list on transient network error.
    }
  }

  async ensureAtLeastOne(cwd?: string): Promise<void> {
    if (!this.loaded()) {
      await this.load();
    }
    if (!this.available()) {
      return;
    }
    if (this.terminals().length > 0) {
      if (!this.activeTerminalId()) {
        this.activeTerminalId.set(this.terminals()[0]?.id ?? null);
      }
      return;
    }
    await this.createTerminal({ cwd });
  }

  setViewportGeometry(cols: number, rows: number, estimated = false): void {
    if (cols <= 0 || rows <= 0) return;
    if (estimated && this.preferredCols && this.preferredRows) return;
    this.preferredCols = Math.round(cols);
    this.preferredRows = Math.round(rows);
  }

  async createTerminal(
    options: Omit<CreateShellTerminalRequest, 'kind'> = {},
  ): Promise<TerminalSessionInfo | null> {
    if (this.creating()) return null;
    this.creating.set(true);
    this.error.set(null);
    try {
      const cols = options.cols ?? this.preferredCols;
      const rows = options.rows ?? this.preferredRows;
      const created = await this.api.createTerminal({
        kind: 'shell',
        ...options,
        ...(cols ? { cols } : {}),
        ...(rows ? { rows } : {}),
      });
      this.terminals.update((list) => [...list, created]);
      this.activeTerminalId.set(created.id);
      return created;
    } catch (err) {
      this.error.set(
        extractApiErrorMessage(err, 'Failed to create terminal.'),
      );
      return null;
    } finally {
      this.creating.set(false);
    }
  }

  selectTerminal(id: string): void {
    if (this.terminals().some((t) => t.id === id)) {
      this.activeTerminalId.set(id);
    }
  }

  async renameTerminal(id: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const updated = await this.api.renameTerminal(id, trimmed);
      this.terminals.update((list) =>
        list.map((t) => (t.id === id ? updated : t)),
      );
    } catch (err) {
      this.error.set(extractApiErrorMessage(err, 'Failed to rename terminal.'));
    }
  }

  async restartTerminal(id: string): Promise<void> {
    this.error.set(null);
    try {
      const updated = await this.api.restartTerminal(id);
      this.terminals.update((list) =>
        list.map((t) => (t.id === id ? updated : t)),
      );
      this.restartTokens.update((map) => ({
        ...map,
        [id]: (map[id] ?? 0) + 1,
      }));
    } catch (err) {
      this.error.set(
        extractApiErrorMessage(err, 'Failed to restart terminal.'),
      );
    }
  }

  async clearTerminal(id: string): Promise<void> {
    try {
      await this.api.clearTerminal(id);
    } catch {
      // Still clear locally even if server request failed.
    }
    this.clearTokens.update((map) => ({
      ...map,
      [id]: (map[id] ?? 0) + 1,
    }));
  }

  async closeTerminal(id: string): Promise<void> {
    const list = this.terminals();
    const index = list.findIndex((t) => t.id === id);
    if (index === -1) return;

    const remaining = list.filter((t) => t.id !== id);
    this.terminals.set(remaining);
    if (this.activeTerminalId() === id) {
      const next = remaining[Math.min(index, remaining.length - 1)] ?? null;
      this.activeTerminalId.set(next?.id ?? null);
    }

    try {
      await this.api.closeTerminal(id);
    } catch {
      // Already closed on server.
    }
  }

  async closeAllTerminals(): Promise<void> {
    const ids = this.terminals().map((t) => t.id);
    this.terminals.set([]);
    this.activeTerminalId.set(null);
    await Promise.all(
      ids.map((id) => this.api.closeTerminal(id).catch(() => {})),
    );
  }

  markExited(id: string, exitCode: number | null): void {
    this.terminals.update((list) =>
      list.map((t) =>
        t.id === id ? { ...t, status: 'exited', exitCode } : t,
      ),
    );
  }

  private applyPreferredActive(preferredActiveId?: string | null): void {
    const list = this.terminals();
    if (!list.length) {
      this.activeTerminalId.set(null);
      return;
    }
    const candidate = preferredActiveId ?? this.activeTerminalId();
    if (candidate && list.some((t) => t.id === candidate)) {
      this.activeTerminalId.set(candidate);
    } else {
      this.activeTerminalId.set(list[0]!.id);
    }
  }
}
