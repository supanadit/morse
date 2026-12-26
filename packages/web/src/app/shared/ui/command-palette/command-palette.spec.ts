import { TestBed } from '@angular/core/testing';
import type { PaletteItem } from '@shared/utils/command-palette';
import { CommandPalette } from './command-palette';

describe('CommandPalette', () => {
  function sampleItems(spy: (id: string) => void = () => {}): PaletteItem[] {
    return [
      {
        id: 'command:new',
        kind: 'command',
        label: 'New session',
        shortcut: 'Ctrl+Alt+N',
        run: () => spy('new'),
      },
      {
        id: 'command:toggle-sidebar',
        kind: 'command',
        label: 'Hide sidebar',
        run: () => spy('sidebar'),
      },
      {
        id: 'session:s1',
        kind: 'session',
        label: 'Refactor auth flow',
        description: '/work/morse',
        badge: 'running',
        run: () => spy('s1'),
      },
      {
        id: 'project:morse',
        kind: 'project',
        label: 'morse',
        description: '/work/morse',
        run: () => spy('proj'),
      },
    ];
  }

  function press(key: string, shiftKey = false): void {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  it('filters by query, navigates with arrows/Tab, and emits the selected item', async () => {
    const selected: PaletteItem[] = [];
    const fixture = TestBed.createComponent(CommandPalette);
    fixture.componentRef.setInput('items', sampleItems());
    fixture.componentInstance.selectItem.subscribe((item) => selected.push(item));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const activeLabel = () => el.querySelector('.row.active .label')?.textContent?.trim();

    expect(activeLabel()).toBe('New session');
    press('ArrowDown');
    fixture.detectChanges();
    expect(activeLabel()).toBe('Hide sidebar');

    // Tab jumps to next group (Sessions)
    press('Tab');
    fixture.detectChanges();
    expect(activeLabel()).toBe('Refactor auth flow');

    press('Enter');
    fixture.detectChanges();
    expect(selected.map((i) => i.id)).toEqual(['session:s1']);
  });

  it('toggles source prefix chips and filters to that section', () => {
    const fixture = TestBed.createComponent(CommandPalette);
    fixture.componentRef.setInput('items', sampleItems());
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const chips = Array.from(el.querySelectorAll('.prefix-chip')) as HTMLButtonElement[];
    chips.find((c) => c.textContent?.includes('sessions'))?.click();
    fixture.detectChanges();

    const titles = Array.from(el.querySelectorAll('.group-title')).map((t) =>
      t.textContent?.trim(),
    );
    expect(titles).toEqual(['Sessions']);
    expect(el.querySelector('.active-prefix')?.textContent?.trim()).toBe('#');
  });

  it('emits dismiss on Escape and backdrop click', () => {
    const spy = vi.fn();
    let dismissed = 0;
    const fixture = TestBed.createComponent(CommandPalette);
    fixture.componentRef.setInput('items', sampleItems(spy));
    fixture.componentInstance.dismiss.subscribe(() => {
      dismissed += 1;
    });
    fixture.detectChanges();

    press('Escape');
    expect(dismissed).toBe(1);

    (fixture.nativeElement.querySelector('.palette-backdrop') as HTMLElement).click();
    expect(dismissed).toBe(2);
  });
});
