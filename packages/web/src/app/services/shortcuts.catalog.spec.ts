import { TestBed } from '@angular/core/testing';
import { ShortcutService } from './shortcut.service';
import {
  SHORTCUTS,
  bindingLabel,
  isManagedShortcut,
  matches,
} from './shortcuts.catalog';

function keyEvent(init: KeyboardEventInit & { target?: EventTarget | null }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  Object.defineProperty(event, 'target', { value: init.target ?? document.body });
  return event;
}

describe('shortcuts.catalog', () => {
  it('thinking.pick is Ctrl+Alt+R, not Ctrl+T', () => {
    const spec = SHORTCUTS.find((s) => s.id === 'thinking.pick');
    expect(spec).toBeDefined();
    expect(isManagedShortcut(spec!)).toBe(true);
    const binding = isManagedShortcut(spec!) ? spec.binding : [];
    expect(bindingLabel(binding, false)).toBe('Ctrl+Alt+R');
  });

  it('model.pick and thinking.pick do not collide', () => {
    const model = SHORTCUTS.find((s) => s.id === 'model.pick');
    const thinking = SHORTCUTS.find((s) => s.id === 'thinking.pick');
    expect(isManagedShortcut(model!)).toBe(true);
    expect(isManagedShortcut(thinking!)).toBe(true);
    expect(
      bindingLabel(isManagedShortcut(model!) ? model!.binding : [], false),
    ).toBe('Ctrl+Alt+M');
    expect(
      bindingLabel(isManagedShortcut(thinking!) ? thinking!.binding : [], false),
    ).toBe('Ctrl+Alt+R');
  });

  it('print labels per platform', () => {
    expect(bindingLabel({ key: 'n', mod: true, alt: true }, false)).toBe('Ctrl+Alt+N');
    expect(bindingLabel({ key: 'n', mod: true, alt: true }, true)).toBe('⌘⌥N');
    expect(bindingLabel({ key: 'f', mod: true, shift: true }, false)).toBe('Ctrl+Shift+F');
    expect(bindingLabel({ key: 'f', mod: true, shift: true }, true)).toBe('⌘⇧F');
  });

  it('requires Shift for find.inFiles and does not hijack plain Ctrl+F', () => {
    const spec = SHORTCUTS.find((s) => s.id === 'find.inFiles');
    expect(spec).toBeDefined();
    expect(isManagedShortcut(spec!)).toBe(true);
    const binding = isManagedShortcut(spec!) ? spec.binding : [];
    expect(matches(binding, keyEvent({ key: 'f', ctrlKey: true }))).toBe(false);
    expect(matches(binding, keyEvent({ key: 'f', ctrlKey: true, shiftKey: true }))).toBe(true);
  });
});

describe('ShortcutService', () => {
  let service: ShortcutService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(ShortcutService);
  });

  it('dispatches Ctrl+Alt+R to thinking.pick', () => {
    let ran = 0;
    const off = service.bind('thinking.pick', () => {
      ran += 1;
    });
    const event = keyEvent({ key: 'r', ctrlKey: true, altKey: true });
    service.dispatch(event);
    expect(ran).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    off();
  });

  it('does not dispatch Ctrl+T (browser new tab)', () => {
    let ran = 0;
    const off = service.bind('thinking.pick', () => {
      ran += 1;
    });
    service.dispatch(keyEvent({ key: 't', ctrlKey: true }));
    expect(ran).toBe(0);
    off();
  });

  it('fires Ctrl+K palette while typing, and plain keys only outside fields', () => {
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    let palette = 0;
    const off = service.bind('command.palette', () => {
      palette += 1;
    });
    // Ctrl+K is whileTyping:true — fires from the field
    service.dispatch(
      keyEvent({ key: 'k', ctrlKey: true, target: textarea }),
    );
    expect(palette).toBe(1);

    let search = 0;
    const offSearch = service.bind('session.search', () => {
      search += 1;
    });
    // "/" stays with the field it was typed in
    service.dispatch(keyEvent({ key: '/', target: textarea }));
    expect(search).toBe(0);
    service.dispatch(keyEvent({ key: '/', target: document.body }));
    expect(search).toBe(1);

    let help = 0;
    const offHelp = service.bind('help.shortcuts', () => {
      help += 1;
    });
    // "?" stays with the field it was typed in
    service.dispatch(keyEvent({ key: '?', target: textarea }));
    expect(help).toBe(0);
    service.dispatch(keyEvent({ key: '?', target: document.body }));
    expect(help).toBe(1);
    textarea.remove();
    off();
    offSearch();
    offHelp();
  });

  it('allows Ctrl+K to toggle its own overlay closed, but stands down over other modals', () => {
    let palette = 0;
    const off = service.bind('command.palette', () => {
      palette += 1;
    });
    service.dispatch(
      keyEvent({ key: 'k', ctrlKey: true }),
      true,
      false,
      false,
    );
    expect(palette).toBe(0);

    service.dispatch(
      keyEvent({ key: 'k', ctrlKey: true }),
      true,
      false,
      true,
    );
    expect(palette).toBe(1);
    off();
  });

  it('allows Ctrl+Shift+F to toggle its own overlay closed, but stands down over other modals', () => {
    let find = 0;
    const off = service.bind('find.inFiles', () => {
      find += 1;
    });
    service.dispatch(
      keyEvent({ key: 'f', ctrlKey: true, shiftKey: true }),
      true,
      false,
      false,
      false,
    );
    expect(find).toBe(0);

    service.dispatch(
      keyEvent({ key: 'f', ctrlKey: true, shiftKey: true }),
      true,
      false,
      false,
      true,
    );
    expect(find).toBe(1);
    off();
  });

  it('stands down overlay bindings while a modal is open', () => {
    let ran = 0;
    const off = service.bind('model.pick', () => {
      ran += 1;
    });
    const event = keyEvent({ key: 'm', ctrlKey: true, altKey: true });
    service.dispatch(event, true, false);
    expect(ran).toBe(0);
    service.dispatch(
      keyEvent({ key: 'm', ctrlKey: true, altKey: true }),
      false,
      false,
    );
    expect(ran).toBe(1);
    off();
  });

  it('disposer removes the handler so help rows go unavailable', () => {
    const off = service.bind('session.new', () => {});
    expect(service.isBound('session.new')).toBe(true);
    off();
    expect(service.isBound('session.new')).toBe(false);
  });

  it('matches() treats Shift as productive, not a modifier', () => {
    expect(
      matches(
        { key: 'n', mod: true, alt: true },
        keyEvent({ key: 'n', ctrlKey: true, altKey: true, shiftKey: true }),
      ),
    ).toBe(true);
  });
});
