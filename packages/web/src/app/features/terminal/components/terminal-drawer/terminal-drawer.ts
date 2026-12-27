import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type {
  TerminalSessionInfo,
  TerminalShellProfile,
} from '@morse/protocol';
import { TerminalPane } from '../terminal-pane/terminal-pane';
import { TerminalWorkbenchService } from '../../services/terminal-workbench.service';

@Component({
  selector: 'app-terminal-drawer',
  imports: [TerminalPane],
  templateUrl: './terminal-drawer.html',
  styleUrl: './terminal-drawer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:pointerdown)': 'onDocumentPointerDown($event)',
    '(document:keydown.escape)': 'closeMenus()',
  },
})
export class TerminalDrawer {
  protected readonly store = inject(TerminalWorkbenchService);
  private readonly hostEl = inject(ElementRef<HTMLElement>);

  readonly cwd = input<string | undefined>(undefined);
  readonly maximized = input<boolean>(false);

  readonly toggleMaximized = output<void>();
  readonly hideDrawer = output<void>();

  protected readonly shellMenuOpen = signal(false);
  protected readonly moreMenuOpen = signal(false);
  protected readonly editingId = signal<string | null>(null);

  private readonly renameInputRef =
    viewChild<ElementRef<HTMLInputElement>>('renameInput');

  constructor() {
    effect(() => {
      const inputEl = this.renameInputRef()?.nativeElement;
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      }
    });
  }

  protected onDocumentPointerDown(event: PointerEvent): void {
    if (!this.shellMenuOpen() && !this.moreMenuOpen()) return;
    const target = event.target as Node | null;
    if (target && !this.hostEl.nativeElement.contains(target)) {
      this.closeMenus();
    }
  }

  protected closeMenus(): void {
    this.shellMenuOpen.set(false);
    this.moreMenuOpen.set(false);
  }

  protected toggleShellMenu(event: Event): void {
    event.stopPropagation();
    this.moreMenuOpen.set(false);
    this.shellMenuOpen.update((v) => !v);
  }

  protected toggleMoreMenu(event: Event): void {
    event.stopPropagation();
    this.shellMenuOpen.set(false);
    this.moreMenuOpen.update((v) => !v);
  }

  protected async newDefaultTerminal(): Promise<void> {
    this.closeMenus();
    this.syncEstimatedGeometry();
    await this.store.createTerminal({ cwd: this.cwd() });
  }

  protected async newShellTerminal(profile: TerminalShellProfile): Promise<void> {
    this.closeMenus();
    this.syncEstimatedGeometry();
    await this.store.createTerminal({
      cwd: this.cwd(),
      shell: profile.command,
      args: profile.args,
      title: profile.isDefault ? 'Local' : profile.label,
    });
  }

  private syncEstimatedGeometry(): void {
    const body = this.hostEl.nativeElement.querySelector(
      '.term-body',
    ) as HTMLElement | null;
    if (!body || body.clientWidth <= 0 || body.clientHeight <= 0) return;
    const estCols = Math.max(40, Math.floor((body.clientWidth - 20) / 7.3));
    const estRows = Math.max(8, Math.floor((body.clientHeight - 8) / 15));
    this.store.setViewportGeometry(estCols, estRows, true);
  }

  protected selectTab(term: TerminalSessionInfo): void {
    this.store.selectTerminal(term.id);
  }

  protected closeTab(term: TerminalSessionInfo, event: Event): void {
    event.stopPropagation();
    void this.store.closeTerminal(term.id);
  }

  protected onTabAuxClick(term: TerminalSessionInfo, event: MouseEvent): void {
    if (event.button === 1) {
      event.preventDefault();
      void this.store.closeTerminal(term.id);
    }
  }

  protected beginRename(term: TerminalSessionInfo, event?: Event): void {
    event?.stopPropagation();
    this.closeMenus();
    this.editingId.set(term.id);
  }

  protected onRenameKey(term: TerminalSessionInfo, event: KeyboardEvent): void {
    const input = event.target as HTMLInputElement;
    if (event.key === 'Enter') {
      event.preventDefault();
      this.commitRename(term.id, input.value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.editingId.set(null);
    }
  }

  protected commitRename(id: string, value: string): void {
    if (this.editingId() !== id) return;
    this.editingId.set(null);
    const trimmed = value.trim();
    if (trimmed) {
      void this.store.renameTerminal(id, trimmed);
    }
  }

  protected clearActive(): void {
    this.closeMenus();
    const active = this.store.activeTerminal();
    if (active) {
      void this.store.clearTerminal(active.id);
    }
  }

  protected restartActive(): void {
    this.closeMenus();
    const active = this.store.activeTerminal();
    if (active) {
      void this.store.restartTerminal(active.id);
    }
  }

  protected renameActive(): void {
    const active = this.store.activeTerminal();
    if (active) {
      this.beginRename(active);
    }
  }

  protected closeAll(): void {
    this.closeMenus();
    void this.store.closeAllTerminals();
  }

  protected tabTooltip(term: TerminalSessionInfo): string {
    const parts = [term.title, term.cwd];
    if (term.commandLabel) {
      parts.push(term.commandLabel);
    }
    return `${parts.join(' — ')} (double-click to rename)`;
  }

  protected restartTokenFor(id: string): number {
    return this.store.restartTokens()[id] ?? 0;
  }

  protected clearTokenFor(id: string): number {
    return this.store.clearTokens()[id] ?? 0;
  }
}
