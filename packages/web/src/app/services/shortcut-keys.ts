import { DestroyRef, Injectable, inject } from '@angular/core';
import { ShortcutService } from './shortcut.service';

/** Modal state the registry consults; the App shell supplies the signals. */
export interface ShortcutModalState {
  modalOpen: () => boolean;
  shortcutsOpen: () => boolean;
  paletteOpen?: () => boolean;
  findOpen?: () => boolean;
}

/**
 * The DOM half of the keyboard: one capture-phase `keydown` listener on the
 * document, forwarding every press to `ShortcutService.dispatch`.
 *
 * Capture, so a panel that stops propagation on its own key (the slash palette
 * does, for the arrows) cannot swallow a shortcut on the way past. The listener
 * is attached when this is constructed, which is why the app injects it once —
 * the registry itself never touches `document`.
 */
@Injectable({ providedIn: 'root' })
export class ShortcutKeys {
  private readonly shortcuts = inject(ShortcutService);
  private modalState: ShortcutModalState | null = null;

  constructor() {
    const target = (globalThis as { document?: Document }).document;
    if (!target) {
      return;
    }
    const onKeydown = (event: KeyboardEvent): void =>
      this.shortcuts.dispatch(
        event,
        this.modalState?.modalOpen() ?? false,
        this.modalState?.shortcutsOpen() ?? false,
        this.modalState?.paletteOpen?.() ?? false,
        this.modalState?.findOpen?.() ?? false,
      );
    target.addEventListener('keydown', onKeydown, true);
    inject(DestroyRef).onDestroy(() => target.removeEventListener('keydown', onKeydown, true));
  }

  /** The shell supplies its modal signals once, at boot. */
  setModalState(state: ShortcutModalState): void {
    this.modalState = state;
  }
}
