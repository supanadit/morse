import { TestBed } from '@angular/core/testing';
import { UiDropdown } from './ui-dropdown';
import type { DropdownOption } from './ui-dropdown.models';

describe('UiDropdown', () => {
  const options: DropdownOption[] = [
    { id: 'a', label: 'Alpha', group: 'First' },
    { id: 'b', label: 'Beta', group: 'Second', disabled: true },
    { id: 'c', label: 'Gamma', group: 'First' },
  ];

  it('toggles menu, emits selected option, and ignores disabled options', () => {
    const fixture = TestBed.createComponent(UiDropdown);
    fixture.componentRef.setInput('options', options);
    fixture.componentRef.setInput('value', 'a');
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    const emitted: string[] = [];
    comp.valueChange.subscribe((v) => emitted.push(v));

    comp.openMenu();
    fixture.detectChanges();
    expect(comp.isOpen()).toBe(true);

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('.dropdown-item'),
    ) as HTMLButtonElement[];
    expect(buttons.length).toBe(3);

    // Disabled item should not emit or close
    buttons.find((b) => b.textContent?.includes('Beta'))?.click();
    expect(emitted).toEqual([]);

    // Enabled item emits and closes
    buttons.find((b) => b.textContent?.includes('Gamma'))?.click();
    expect(emitted).toEqual(['c']);
    expect(comp.isOpen()).toBe(false);
  });

  it('closes on Escape keydown', () => {
    const fixture = TestBed.createComponent(UiDropdown);
    fixture.componentRef.setInput('options', options);
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    comp.openMenu();
    expect(comp.isOpen()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(comp.isOpen()).toBe(false);
  });
});
