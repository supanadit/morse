/**
 * The keyboard's catalog: every action, the keys it answers to, and how those
 * keys are printed.
 *
 * Nothing here touches the DOM or Angular. `ShortcutService` matches and
 * dispatches it, `shortcut-keys.ts` listens for it, and the help dialog prints
 * it — one list, so what the dialog promises is what the keyboard does.
 */

/** Every action the keyboard can run. The catalog and its owners meet here. */
export type ActionId =
  | 'command.palette'
  | 'find.inFiles'
  | 'terminal.toggle'
  | 'session.new'
  | 'session.search'
  | 'model.pick'
  | 'thinking.pick'
  | 'context.compact'
  | 'help.shortcuts';

/**
 * Keys a surface owns itself (`Enter` belongs to the prompt). They are listed so
 * the help is complete, and never dispatched from here — the surface would fight
 * the service over them.
 */
export type LocalKeyId = 'prompt.send' | 'prompt.newline' | 'prompt.commands';

export type ShortcutId = ActionId | LocalKeyId;

export type ShortcutGroup = 'Navigate' | 'Session' | 'Model' | 'Context' | 'Typing' | 'Help';

/**
 * A key combination. `key` is compared against `KeyboardEvent.key`, lower-cased
 * for letters; `mod` is Cmd on macOS and Ctrl anywhere else, `alt` is Option on
 * macOS.
 *
 * Shift is deliberately not part of a binding: it is how a keyboard *produces* a
 * character (`?` needs it), and holding it while pressing Ctrl+Alt+N still means
 * "new session".
 */
export interface Binding {
  readonly key: string;
  readonly mod?: true;
  readonly alt?: true;
  readonly shift?: true;
}

interface ShortcutBase {
  readonly id: ShortcutId;
  readonly group: ShortcutGroup;
  readonly label: string;
  /** One line under the label: what happens, and where the limit is. */
  readonly detail: string;
}

/** A shortcut the service matches on every keydown. */
export interface ManagedShortcut extends ShortcutBase {
  readonly id: ActionId;
  /**
   * One gesture, or several that mean the same thing. An array is how a second
   * key reaches one action without a second catalog row: the `?` dialog still
   * prints a single line, with its keys joined by `/`.
   */
  readonly binding: Binding | readonly Binding[];
  /**
   * The action puts something on top of the app. While a dialog is already up
   * these stand down — a picker opened behind a modal is a bug, not a feature.
   */
  readonly overlay?: true;
  /**
   * Fires with the caret in a text field. A modified combination is not a
   * character, so it is safe there; `/` and `?` are characters and stay with the
   * field they were typed in.
   */
  readonly whileTyping?: true;
}

/** A key the surface itself handles, printed as a reference row. */
export interface LocalShortcut extends ShortcutBase {
  readonly id: LocalKeyId;
  readonly keys: string;
}

export type ShortcutSpec = ManagedShortcut | LocalShortcut;

/**
 * The catalog, in the order the help dialog prints it. One list, two readers:
 * `ShortcutService` matches and dispatches it and the dialog prints it, so what
 * the dialog promises is what the keyboard does.
 *
 * The letters are `mod+alt+…` on purpose. A bare `Ctrl+N`/`Ctrl+T`/`Ctrl+W` never
 * reaches the page (the browser keeps those), `/` and `?` are the conventions
 * for search and help outside a text field, and modified combinations are
 * ignored by no one while the user is typing a prompt.
 *
 * The thinking level deliberately avoids `T`: Ctrl+T is New Tab in browsers and
 * the terminal shortcut in VS Code. `R` for reasoning keeps the `mod+alt+letter`
 * shape without colliding with either.
 */
export const SHORTCUTS: readonly ShortcutSpec[] = [
  {
    id: 'command.palette',
    group: 'Navigate',
    label: 'Command palette',
    detail: 'Run commands, switch tabs, open sessions, start in a project, or change model, mode, and thinking level. Prefix with >, #, or : to filter.',
    binding: { key: 'k', mod: true },
    overlay: true,
    whileTyping: true,
  },
  {
    id: 'find.inFiles',
    group: 'Navigate',
    label: 'Find in files',
    detail: 'Search text across project files with file mask, scopes, options, and live code preview.',
    binding: { key: 'f', mod: true, shift: true },
    overlay: true,
    whileTyping: true,
  },
  {
    id: 'terminal.toggle',
    group: 'Navigate',
    label: 'Toggle terminal',
    detail: 'Opens or hides the persistent bottom terminal drawer. Running shells survive tab and browser closes until you close them or run morse stop.',
    binding: { key: '`', mod: true },
    whileTyping: true,
  },
  {
    id: 'session.new',
    group: 'Session',
    label: 'New session',
    detail: 'Starts a new session — on a browser host it still asks which folder first.',
    binding: { key: 'n', mod: true, alt: true },
  },
  {
    id: 'session.search',
    group: 'Session',
    label: 'Focus the session search',
    detail: 'Opens the sidebar when the layout hid it, and puts the caret in the field.',
    binding: { key: '/' },
  },
  {
    id: 'model.pick',
    group: 'Model',
    label: 'Change model',
    detail: 'Opens the model chooser in the composer.',
    binding: { key: 'm', mod: true, alt: true },
    overlay: true,
    whileTyping: true,
  },
  {
    id: 'thinking.pick',
    group: 'Model',
    label: 'Change thinking level',
    detail: 'Opens the reasoning-level chooser next to the model. Ctrl+Alt+R — not T, which is New Tab / terminal.',
    binding: { key: 'r', mod: true, alt: true },
    overlay: true,
    whileTyping: true,
  },
  {
    id: 'context.compact',
    group: 'Context',
    label: 'Compact the conversation',
    detail: 'Asks first: the engine replaces what it remembers with a summary.',
    binding: { key: 'c', mod: true, alt: true },
    overlay: true,
    whileTyping: true,
  },
  {
    id: 'prompt.send',
    group: 'Typing',
    label: 'Send the prompt',
    detail: 'While the prompt has the caret. During a run, the same key queues or steers the agent instead.',
    keys: 'Enter',
  },
  {
    id: 'prompt.newline',
    group: 'Typing',
    label: 'New line',
    detail: 'The prompt grows with the text rather than sending it.',
    keys: 'Shift+Enter',
  },
  {
    id: 'prompt.commands',
    group: 'Typing',
    label: 'Slash commands',
    detail: 'The commands Morse and the engine understand, filtered as you type.',
    keys: '/',
  },
  {
    id: 'help.shortcuts',
    group: 'Help',
    label: 'This list',
    detail: 'Opens and closes these rows, outside a text field.',
    binding: { key: '?' },
    overlay: true,
  },
];

export function isManagedShortcut(spec: ShortcutSpec): spec is ManagedShortcut {
  return 'binding' in spec;
}

/** True on the platforms where `mod` is Cmd and `alt` is Option. */
export function isApple(): boolean {
  const navigator = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return /mac|iphone|ipad/i.test(navigator?.userAgent ?? '');
}

/**
 * How the keys are printed for this machine: `Ctrl+Alt+N` / `⌘⌥N`. Letters are
 * upper-cased, symbols (`?`, `/`) are left alone.
 */
export function bindingLabel(binding: Binding | readonly Binding[], apple = isApple()): string {
  return asBindings(binding)
    .map((one) => labelOne(one, apple))
    .join(' / ');
}

/** One combination, printed for this machine. */
function labelOne(binding: Binding, apple: boolean): string {
  const parts: string[] = [];
  if (binding.mod === true) {
    parts.push(apple ? '⌘' : 'Ctrl');
  }
  if (binding.alt === true) {
    parts.push(apple ? '⌥' : 'Alt');
  }
  if (binding.shift === true) {
    parts.push(apple ? '⇧' : 'Shift');
  }
  parts.push(binding.key.length === 1 && /[a-z]/.test(binding.key) ? binding.key.toUpperCase() : binding.key);
  return apple ? parts.join('') : parts.join('+');
}

/** A single binding as a one-element list, so the matcher and printer share a shape. */
function asBindings(binding: Binding | readonly Binding[]): readonly Binding[] {
  return Array.isArray(binding) ? binding : [binding as Binding];
}

/**
 * The key and its modifiers, compared exactly — except Shift, which is how a
 * keyboard *produces* a key: `Ctrl+Alt+Shift+N` is still the gesture for "new
 * session" (same letters), while `Ctrl+Shift+M` alone is not the model chooser.
 */
export function matches(binding: Binding | readonly Binding[], event: KeyboardEvent): boolean {
  return asBindings(binding).some((one) => matchesOne(one, event));
}

function matchesOne(binding: Binding, event: KeyboardEvent): boolean {
  if (event.key.toLowerCase() !== binding.key.toLowerCase()) {
    return false;
  }
  if ((binding.mod === true) !== (isApple() ? event.metaKey : event.ctrlKey)) {
    return false;
  }
  if (binding.shift === true && !event.shiftKey) {
    return false;
  }
  return (binding.alt === true) === event.altKey;
}

/**
 * Where a character would land: `/` and `?` belong to a field the caret is in,
 * not to the shell.
 */
export function isEditable(target: EventTarget | null): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  if (element === null || typeof element.tagName !== 'string') {
    return false;
  }
  const tag = element.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true;
}
