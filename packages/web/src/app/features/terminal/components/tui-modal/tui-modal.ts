import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  type OnDestroy,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Terminal } from '@xterm/xterm';
import { TerminalApiService } from '@core/api/terminal-api.service';

@Component({
  selector: 'app-tui-modal',
  templateUrl: './tui-modal.html',
  styleUrl: './tui-modal.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TuiModal implements OnDestroy {
  private readonly api = inject(TerminalApiService);

  readonly engineId = input.required<string>();
  readonly actionId = input.required<string>();
  readonly title = input<string>('Terminal');
  readonly cwd = input<string | undefined>(undefined);

  readonly dismiss = output<void>();

  private readonly hostRef =
    viewChild<ElementRef<HTMLElement>>('terminalHost');

  protected readonly status = signal<'starting' | 'running' | 'exited' | 'error'>(
    'starting',
  );
  protected readonly commandLabel = signal<string>('');
  protected readonly exitCode = signal<number | null>(null);
  protected readonly errorMessage = signal<string | null>(null);

  private terminal?: Terminal;
  private fitAddon?: FitAddon;
  private resizeObserver?: ResizeObserver;
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private unsubscribeEvents?: () => void;
  private sessionId?: string;
  private inputChain: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor() {
    afterNextRender(() => {
      this.initTerminal();
      void this.startSession();
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = undefined;
    }
    this.resizeObserver?.disconnect();
    this.teardownSession();
    this.terminal?.dispose();
    this.terminal = undefined;
  }

  protected close(): void {
    this.dismiss.emit();
  }

  protected restart(): void {
    this.teardownSession();
    this.terminal?.clear();
    this.terminal?.reset();
    void this.startSession();
  }

  private initTerminal(): void {
    const container = this.hostRef()?.nativeElement;
    if (!container) return;

    const isLight =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: light)').matches === true;

    const terminal = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1,
      fontFamily:
        "'JetBrainsMono Nerd Font', 'JetBrainsMono Nerd Font Mono', 'JetBrainsMono NF', 'CaskaydiaCove Nerd Font', 'FiraCode Nerd Font', 'MesloLGS NF', 'Hack Nerd Font', 'JetBrains Mono', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'Noto Color Emoji', 'Apple Color Emoji', 'Segoe UI Emoji', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: isLight
        ? {
            background: '#fafafa',
            foreground: '#18181b',
            cursor: '#2563eb',
            selectionBackground: 'rgba(37, 99, 235, 0.22)',
          }
        : {
            background: '#0f1012',
            foreground: '#e4e4e7',
            cursor: '#60a5fa',
            selectionBackground: 'rgba(59, 130, 246, 0.30)',
          },
      scrollback: 5000,
    });
    const fitAddon = new FitAddon();
    const unicode11Addon = new Unicode11Addon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(unicode11Addon);
    terminal.unicode.activeVersion = '11';
    terminal.open(container);
    fitAddon.fit();
    terminal.focus();

    terminal.onData((data) => {
      const id = this.sessionId;
      if (!id || this.status() !== 'running') {
        return;
      }
      // Serialize POSTs so rapid typing and multi-byte escape sequences stay ordered.
      this.inputChain = this.inputChain
        .then(() => this.api.sendTerminalInput(id, data))
        .catch(() => {});
    });

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        if (this.resizeTimer) {
          clearTimeout(this.resizeTimer);
        }
        this.resizeTimer = setTimeout(() => this.syncSize(), 60);
      });
      observer.observe(container);
      this.resizeObserver = observer;
    }

    this.terminal = terminal;
    this.fitAddon = fitAddon;
  }

  private async startSession(): Promise<void> {
    this.status.set('starting');
    this.exitCode.set(null);
    this.errorMessage.set(null);
    const cols = this.terminal?.cols ?? 100;
    const rows = this.terminal?.rows ?? 30;

    try {
      const info = await this.api.createTerminal({
        engineId: this.engineId(),
        actionId: this.actionId(),
        cwd: this.cwd(),
        cols,
        rows,
      });
      if (this.destroyed) {
        void this.api.closeTerminal(info.id).catch(() => {});
        return;
      }
      this.sessionId = info.id;
      this.commandLabel.set(info.commandLabel);
      this.status.set('running');
      this.unsubscribeEvents = this.api.subscribeTerminalEvents(
        info.id,
        (event) => {
          if (event.type === 'data') {
            this.terminal?.write(event.data);
          } else if (event.type === 'exit') {
            this.exitCode.set(event.exitCode);
            this.status.set('exited');
          }
        },
        () => {
          if (this.status() === 'running') {
            this.status.set('error');
            this.errorMessage.set('Lost connection to terminal stream.');
          }
        },
      );
      this.syncSize();
      this.terminal?.focus();
    } catch (error) {
      if (this.destroyed) return;
      const msg =
        error instanceof Error ? error.message : 'Failed to start terminal';
      this.status.set('error');
      this.errorMessage.set(msg);
      this.terminal?.writeln(`\r\n\x1b[31m${msg}\x1b[0m`);
    }
  }

  private syncSize(): void {
    const fitAddon = this.fitAddon;
    const terminal = this.terminal;
    if (!fitAddon || !terminal) return;
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    const id = this.sessionId;
    if (id && this.status() === 'running') {
      void this.api
        .resizeTerminal(id, terminal.cols, terminal.rows)
        .catch(() => {});
    }
  }

  private teardownSession(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    const id = this.sessionId;
    this.sessionId = undefined;
    if (id) {
      void this.api.closeTerminal(id).catch(() => {});
    }
  }
}
