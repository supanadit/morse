import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import { fileIconKind, type FileIconKind } from '../../utils/file-tree';
import { FileIcon } from '../file-icon/file-icon';

export interface SessionTabItem {
  id: string;
  title: string;
  engineId: string;
  streaming: boolean;
  isDraft?: boolean;
  isFile?: boolean;
  tooltip?: string;
}

export interface SessionFileChipItem {
  id: string;
  title: string;
  /** Shown on a second line only when another open chip shares `title`. */
  dir?: string;
  path: string;
  badge?: string;
}

export interface TabReorderEvent {
  fromIndex: number;
  toIndex: number;
}

interface ContextMenuState {
  kind: 'tab' | 'chip';
  id: string;
  index: number;
  x: number;
  y: number;
}

@Component({
  selector: 'app-session-tabs',
  standalone: true,
  imports: [FileIcon],
  templateUrl: './session-tabs.html',
  styleUrl: './session-tabs.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionTabs {
  readonly tabs = input<SessionTabItem[]>([]);
  readonly activeTabId = input<string | null>(null);
  readonly parentTabId = input<string | null>(null);
  readonly fileChips = input<SessionFileChipItem[]>([]);
  readonly activeChipId = input<string | null>(null);
  readonly isFreshSession = input<boolean>(false);

  readonly selectTab = output<string>();
  readonly closeTab = output<string>();
  readonly selectChip = output<string>();
  readonly closeChip = output<string>();
  readonly closeOtherChips = output<string>();
  readonly closeChipsToRight = output<string>();
  readonly closeAllChips = output<string>();
  readonly closeOthers = output<string>();
  readonly closeToRight = output<string>();
  readonly closeAll = output<void>();
  readonly reorderTabs = output<TabReorderEvent>();
  readonly newTab = output<void>();

  protected readonly fileIconFor = (path: string): FileIconKind =>
    fileIconKind(path, false);

  protected readonly draggingId = signal<string | null>(null);
  protected readonly dragOverId = signal<string | null>(null);
  protected readonly dragOverEdge = signal<'left' | 'right'>('left');
  protected readonly contextMenu = signal<ContextMenuState | null>(null);

  protected readonly canCloseOthers = computed(() => {
    const menu = this.contextMenu();
    if (!menu) return false;
    return (menu.kind === 'chip' ? this.fileChips().length : this.tabs().length) > 1;
  });

  protected readonly canCloseToRight = computed(() => {
    const menu = this.contextMenu();
    if (!menu) return false;
    const length = menu.kind === 'chip' ? this.fileChips().length : this.tabs().length;
    return menu.index < length - 1;
  });

  protected onTabClick(id: string): void {
    this.contextMenu.set(null);
    this.selectTab.emit(id);
  }

  protected onTabAuxClick(event: MouseEvent, id: string): void {
    if (event.button === 1) {
      event.preventDefault();
      this.closeTab.emit(id);
    }
  }

  protected onCloseClick(event: MouseEvent, id: string): void {
    event.stopPropagation();
    this.contextMenu.set(null);
    this.closeTab.emit(id);
  }

  protected onChipClick(id: string): void {
    this.contextMenu.set(null);
    this.selectChip.emit(id);
  }

  protected onChipAuxClick(event: MouseEvent, id: string): void {
    if (event.button === 1) {
      event.preventDefault();
      this.closeChip.emit(id);
    }
  }

  protected onChipCloseClick(event: MouseEvent, id: string): void {
    event.stopPropagation();
    this.contextMenu.set(null);
    this.closeChip.emit(id);
  }

  protected onContextMenu(
    event: MouseEvent,
    tab: SessionTabItem,
    index: number,
  ): void {
    this.openContextMenu(event, 'tab', tab.id, index);
  }

  protected onChipContextMenu(
    event: MouseEvent,
    chip: SessionFileChipItem,
    index: number,
  ): void {
    this.openContextMenu(event, 'chip', chip.id, index);
  }

  private openContextMenu(
    event: MouseEvent,
    kind: 'tab' | 'chip',
    id: string,
    index: number,
  ): void {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 176;
    const menuHeight = 136;
    const x = Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    this.contextMenu.set({ kind, id, index, x, y });
  }

  protected closeMenu(): void {
    this.contextMenu.set(null);
  }

  protected onMenuClose(): void {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (!menu) return;
    if (menu.kind === 'chip') {
      this.closeChip.emit(menu.id);
    } else {
      this.closeTab.emit(menu.id);
    }
  }

  protected onMenuCloseOthers(): void {
    const menu = this.contextMenu();
    const allowed = this.canCloseOthers();
    this.contextMenu.set(null);
    if (!menu || !allowed) return;
    if (menu.kind === 'chip') {
      this.closeOtherChips.emit(menu.id);
    } else {
      this.closeOthers.emit(menu.id);
    }
  }

  protected onMenuCloseToRight(): void {
    const menu = this.contextMenu();
    const allowed = this.canCloseToRight();
    this.contextMenu.set(null);
    if (!menu || !allowed) return;
    if (menu.kind === 'chip') {
      this.closeChipsToRight.emit(menu.id);
    } else {
      this.closeToRight.emit(menu.id);
    }
  }

  protected onMenuCloseAll(): void {
    const menu = this.contextMenu();
    this.contextMenu.set(null);
    if (menu?.kind === 'chip') {
      this.closeAllChips.emit(menu.id);
    } else {
      this.closeAll.emit();
    }
  }

  protected onDragStart(event: DragEvent, tab: SessionTabItem): void {
    this.contextMenu.set(null);
    this.draggingId.set(tab.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', tab.id);
    }
  }

  protected onDragOver(event: DragEvent, target: SessionTabItem): void {
    const sourceId = this.draggingId();
    if (!sourceId || sourceId === target.id) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const el = event.currentTarget as HTMLElement | null;
    if (el) {
      const rect = el.getBoundingClientRect();
      const edge = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
      this.dragOverEdge.set(edge);
    }
    this.dragOverId.set(target.id);
  }

  protected onDrop(event: DragEvent, target: SessionTabItem): void {
    event.preventDefault();
    const sourceId = this.draggingId();
    const edge = this.dragOverEdge();
    this.resetDrag();
    if (!sourceId || sourceId === target.id) return;

    const list = this.tabs();
    const fromIndex = list.findIndex((t) => t.id === sourceId);
    const targetIndex = list.findIndex((t) => t.id === target.id);
    if (fromIndex === -1 || targetIndex === -1) return;

    let toIndex = edge === 'right' ? targetIndex + 1 : targetIndex;
    if (fromIndex < toIndex) {
      toIndex -= 1;
    }
    if (fromIndex !== toIndex) {
      this.reorderTabs.emit({ fromIndex, toIndex });
    }
  }

  protected onDragEnd(): void {
    this.resetDrag();
  }

  @HostListener('document:keydown.escape')
  protected onEscape(): void {
    if (this.contextMenu()) {
      this.contextMenu.set(null);
    }
  }

  private resetDrag(): void {
    this.draggingId.set(null);
    this.dragOverId.set(null);
  }
}
