import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { ShortcutService } from './shortcut.service';

describe('ShortcutService', () => {
  let service: ShortcutService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(ShortcutService);
  });

  it('binds, reports availability, runs, and disposes handlers', () => {
    const run = vi.fn();
    let enabled = true;
    const off = service.bind('command.palette', run, () => enabled);

    expect(service.isBound('command.palette')).toBe(true);
    expect(service.run('command.palette')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    enabled = false;
    expect(service.isBound('command.palette')).toBe(false);
    expect(service.run('command.palette')).toBe(false);

    off();
    expect(service.isBound('command.palette')).toBe(false);
    expect(service.run('command.palette')).toBe(false);
  });

  it('does not overwrite a newer handler when an older disposer runs', () => {
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = service.bind('session.new', first);
    const offSecond = service.bind('session.new', second);

    offFirst();
    expect(service.run('session.new')).toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    offSecond();
    expect(service.isBound('session.new')).toBe(false);
  });

  it('ignores AltGraph and composing keyboard events during dispatch', () => {
    const run = vi.fn();
    const off = service.bind('command.palette', run);

    const composing = new KeyboardEvent('keydown', {
      key: 'k',
      ctrlKey: true,
      isComposing: true,
    });
    service.dispatch(composing);

    const altGr = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true });
    Object.defineProperty(altGr, 'getModifierState', {
      value: (mod: string) => mod === 'AltGraph',
    });
    service.dispatch(altGr);

    expect(run).not.toHaveBeenCalled();
    off();
  });
});
