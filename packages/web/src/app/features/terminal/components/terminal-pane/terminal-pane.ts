import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  type OnDestroy,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { TerminalSessionInfo } from '@morse/protocol';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Terminal, type ILink, type ILinkProvider, type ITheme } from '@xterm/xterm';
import { TerminalApiService } from '@core/api/terminal-api.service';
import { TerminalWorkbenchService } from '../../services/terminal-workbench.service';

const TERMINAL_FONT_FAMILY = [
  "'JetBrainsMono Nerd Font'",
  "'JetBrainsMono Nerd Font Mono'",
  "'JetBrainsMono NF'",
  "'JetBrainsMono NFM'",
  "'CaskaydiaCove Nerd Font'",
  "'Cascadia Code NF'",
  "'FiraCode Nerd Font'",
  "'MesloLGS NF'",
  "'Hack Nerd Font'",
  "'Iosevka Nerd Font'",
  "'JetBrains Mono'",
  "'Symbols Nerd Font Mono'",
  "'Symbols Nerd Font'",
  "'Noto Color Emoji'",
  "'Apple Color Emoji'",
  "'Segoe UI Emoji'",
  'ui-monospace',
  'SFMono-Regular',
  'Menlo',
  'Monaco',
  'Consolas',
  'monospace',
].join(', ');

const URL_REGEX = /\bhttps?:\/\/[^\s"'<>)\]}]+/g;

function isApplePlatform(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return /mac|iphone|ipad/i.test(nav?.userAgent ?? '');
}

function buildTerminalTheme(light: boolean): ITheme {
  if (light) {
    return {
      background: '#fafafa',
      foreground: '#18181b',
      cursor: '#2563eb',
      cursorAccent: '#fafafa',
      selectionBackground: 'rgba(37, 99, 235, 0.22)',
      black: '#18181b',
      red: '#dc2626',
      green: '#16a34a',
      yellow: '#ca8a04',
      blue: '#2563eb',
      magenta: '#9333ea',
      cyan: '#0891b2',
      white: '#e4e4e7',
      brightBlack: '#71717a',
      brightRed: '#ef4444',
      brightGreen: '#22c55e',
      brightYellow: '#eab308',
      brightBlue: '#3b82f6',
      brightMagenta: '#a855f7',
      brightCyan: '#06b6d4',
      brightWhite: '#ffffff',
    };
  }
  return {
    background: '#16171a',
    foreground: '#e2e4e9',
    cursor: '#60a5fa',
    cursorAccent: '#16171a',
    selectionBackground: 'rgba(59, 130, 246, 0.30)',
    black: '#1e1f22',
    red: '#f75464',
    green: '#6aab73',
    yellow: '#e0bb65',
    blue: '#56a8f5',
    magenta: '#c77dbb',
    cyan: '#2aacb8',
    white: '#bcbec4',
    brightBlack: '#6f737a',
    brightRed: '#ff6b7a',
    brightGreen: '#7ec887',
    brightYellow: '#f2cc7e',
    brightBlue: '#70b8ff',
    brightMagenta: '#d895cc',
    brightCyan: '#49c5d1',
    brightWhite: '#ffffff',
  };
}

function registerUrlLinks(terminal: Terminal): void {
  const provider: ILinkProvider = {
    provideLinks(
      lineNumber: number,
      callback: (links: ILink[] | undefined) => void,
    ): void {
      const line = terminal.buffer.active.getLine(lineNumber - 1);
      if (!line) {
        callback(undefined);
        return;
      }
      const text = line.translateToString(true);
      const links: ILink[] = [];
      URL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = URL_REGEX.exec(text)) !== null) {
        const raw = match[0].replace(/[.,;:!?]+$/, '');
        if (!raw) continue;
        links.push({
          text: raw,
          range: {
            start: { x: match.index + 1, y: lineNumber },
            end: { x: match.index + raw.length, y: lineNumber },
          },
          activate: () => {
            window.open(raw, '_blank', 'noopener,noreferrer');
          },
        });
      }
      callback(links.length > 0 ? links : undefined);
    },
  };
  terminal.registerLinkProvider(provider);
}

@Component({
  selector: 'app-terminal-pane',
  templateUrl: './terminal-pane.html',
  styleUrl: './terminal-pane.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TerminalPane implements OnDestroy {
  private readonly api = inject(TerminalApiService);
  private readonly workbench = inject(TerminalWorkbenchService);

  readonly session = input.required<TerminalSessionInfo>();
  readonly active = input<boolean>(false);
  readonly restartToken = input<number>(0);
  readonly clearToken = input<number>(0);

  readonly exited = output<number | null>();
  readonly restartRequest = output<void>();
  readonly closeRequest = output<void>();

  private readonly hostRef =
    viewChild<ElementRef<HTMLElement>>('terminalHost');

  protected readonly connectionState = signal<
    'connecting' | 'connected' | 'disconnected'
  >('connecting');

  private terminal?: Terminal;
  private fitAddon?: FitAddon;
  private resizeObserver?: ResizeObserver;
  private resizeTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private colorSchemeQuery?: MediaQueryList;
  private unsubscribeEvents?: () => void;
  private inputChain: Promise<void> = Promise.resolve();
  private lastCols = 0;
  private lastRows = 0;
  private seenRestartToken = 0;
  private seenClearToken = 0;
  private reconnectAttempts = 0;
  private initialized = false;
  private destroyed = false;

  private readonly onColorSchemeChange = (event: MediaQueryListEvent) => {
    if (this.terminal) {
      this.terminal.options.theme = buildTerminalTheme(event.matches);
    }
  };

  constructor() {
    afterNextRender(() => {
      this.initTerminal();
      this.connectStream();
      this.initialized = true;
      if (this.active()) {
        this.focusAndFit();
      }
    });

    effect(() => {
      const isActive = this.active();
      if (!isActive || !this.initialized) return;
      untracked(() => this.focusAndFit());
    });

    effect(() => {
      const token = this.restartToken();
      if (token <= this.seenRestartToken) return;
      this.seenRestartToken = token;
      if (!this.initialized) return;
      untracked(() => {
        this.terminal?.reset();
        this.reconnectAttempts = 0;
        this.connectStream();
        if (this.active()) {
          this.focusAndFit();
        }
      });
    });

    effect(() => {
      const token = this.clearToken();
      if (token <= this.seenClearToken) return;
      this.seenClearToken = token;
      if (!this.initialized) return;
      untracked(() => {
        this.terminal?.clear();
      });
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.resizeTimer) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.colorSchemeQuery?.removeEventListener(
      'change',
      this.onColorSchemeChange,
    );
    this.resizeObserver?.disconnect();
    // Detach only — NEVER call closeTerminal here so shells survive tab/browser close.
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    this.terminal?.dispose();
    this.terminal = undefined;
    this.fitAddon = undefined;
  }

  protected reconnect(): void {
    this.reconnectAttempts = 0;
    this.terminal?.reset();
    this.connectStream();
    this.focusAndFit();
  }

  private initTerminal(): void {
    const container = this.hostRef()?.nativeElement;
    if (!container) return;

    const isLight =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: light)').matches;

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.colorSchemeQuery = window.matchMedia('(prefers-color-scheme: light)');
      this.colorSchemeQuery.addEventListener('change', this.onColorSchemeChange);
    }

    const terminal = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1,
      fontFamily: TERMINAL_FONT_FAMILY,
      theme: buildTerminalTheme(isLight),
      scrollback: 10_000,
    });

    const fitAddon = new FitAddon();
    const unicode11Addon = new Unicode11Addon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(unicode11Addon);
    terminal.unicode.activeVersion = '11';
    terminal.open(container);
    registerUrlLinks(terminal);

    // Fit synchronously BEFORE connecting SSE so initial zsh PROMPT_SP spaces
    // match the real column width instead of wrapping inside xterm's default 80 cols.
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      try {
        fitAddon.fit();
        this.workbench.setViewportGeometry(terminal.cols, terminal.rows);
      } catch {
        // Ignore fit failures during initial layout.
      }
    }

    const apple = isApplePlatform();
    terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== 'keydown') return true;
      const mod = apple ? event.metaKey : event.ctrlKey;
      const lower = event.key.toLowerCase();

      // Let workbench shortcuts bubble out of xterm.
      if (mod && !event.altKey && (lower === '`' || lower === 'k')) {
        return false;
      }

      // Copy selection with Ctrl+Shift+C (Linux/Win) or Cmd+C (macOS).
      if (
        lower === 'c' &&
        ((apple && event.metaKey && !event.ctrlKey) ||
          (!apple && event.ctrlKey && event.shiftKey)) &&
        terminal.hasSelection()
      ) {
        const selected = terminal.getSelection();
        if (selected && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(selected).catch(() => {});
        }
        return false;
      }

      // Paste with Ctrl+Shift+V (Linux/Win) or Cmd+V (macOS).
      if (
        lower === 'v' &&
        ((apple && event.metaKey && !event.ctrlKey) ||
          (!apple && event.ctrlKey && event.shiftKey))
      ) {
        if (navigator.clipboard?.readText) {
          event.preventDefault();
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (text) {
                this.enqueueInput(text);
              }
            })
            .catch(() => {});
          return false;
        }
      }

      return true;
    });

    terminal.onData((data) => {
      if (this.session().status !== 'running') return;
      this.enqueueInput(data);
    });

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        if (this.resizeTimer) {
          clearTimeout(this.resizeTimer);
        }
        this.resizeTimer = setTimeout(() => this.syncSize(), 50);
      });
      observer.observe(container);
      this.resizeObserver = observer;
    }

    this.terminal = terminal;
    this.fitAddon = fitAddon;
  }

  private enqueueInput(data: string): void {
    const id = this.session().id;
    this.inputChain = this.inputChain
      .then(() => this.api.sendTerminalInput(id, data))
      .catch(() => {});
  }

  private connectStream(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    const id = this.session().id;
    this.connectionState.set('connecting');

    this.unsubscribeEvents = this.api.subscribeTerminalEvents(
      id,
      (event) => {
        if (this.destroyed) return;
        this.connectionState.set('connected');
        this.reconnectAttempts = 0;
        if (event.type === 'data') {
          this.terminal?.write(event.data);
        } else if (event.type === 'exit') {
          this.exited.emit(event.exitCode);
        }
      },
      () => {
        if (this.destroyed || this.session().status === 'exited') return;
        this.unsubscribeEvents?.();
        this.unsubscribeEvents = undefined;
        if (this.reconnectAttempts < 2) {
          this.reconnectAttempts += 1;
          this.connectionState.set('connecting');
          this.reconnectTimer = setTimeout(() => {
            if (!this.destroyed && this.session().status === 'running') {
              this.terminal?.reset();
              this.connectStream();
            }
          }, 800 * this.reconnectAttempts);
        } else {
          this.connectionState.set('disconnected');
        }
      },
    );
  }

  private focusAndFit(): void {
    requestAnimationFrame(() => {
      if (this.destroyed || !this.active()) return;
      this.syncSize();
      this.terminal?.focus();
    });
  }

  private syncSize(): void {
    const container = this.hostRef()?.nativeElement;
    const fitAddon = this.fitAddon;
    const terminal = this.terminal;
    if (
      !container ||
      !fitAddon ||
      !terminal ||
      container.clientWidth <= 0 ||
      container.clientHeight <= 0
    ) {
      return;
    }
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    const cols = terminal.cols;
    const rows = terminal.rows;
    if (cols > 0 && rows > 0) {
      this.workbench.setViewportGeometry(cols, rows);
    }
    if (
      cols > 0 &&
      rows > 0 &&
      (cols !== this.lastCols || rows !== this.lastRows) &&
      this.session().status === 'running'
    ) {
      this.lastCols = cols;
      this.lastRows = rows;
      void this.api.resizeTerminal(this.session().id, cols, rows).catch(() => {});
    }
  }
}
