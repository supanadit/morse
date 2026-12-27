import type { ShortcutGroup, ShortcutId } from '@core/shortcuts/shortcuts.catalog';

export interface ShortcutHelpRow {
  readonly id: ShortcutId;
  readonly label: string;
  readonly detail: string;
  readonly keys: string;
  readonly available: boolean | undefined;
}

export interface ShortcutHelpGroup {
  readonly name: ShortcutGroup;
  readonly rows: readonly ShortcutHelpRow[];
}
