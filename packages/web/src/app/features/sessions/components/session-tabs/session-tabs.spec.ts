import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { SessionTabs } from './session-tabs';
import type {
  SessionFileChipItem,
  SessionTabItem,
} from '../../models/session.models';

describe('SessionTabs context menu', () => {
  const sampleTabs: SessionTabItem[] = [
    { id: 's1', title: 'Session 1', engineId: 'codex', streaming: false },
    { id: 's2', title: 'Session 2', engineId: 'codex', streaming: false },
  ];

  const sampleChips: SessionFileChipItem[] = [
    { id: 'mention:s1:a.ts', title: 'a.ts', path: 'a.ts' },
    { id: 'mention:s1:b.ts', title: 'b.ts', path: 'b.ts' },
    { id: 'mention:s1:c.ts', title: 'c.ts', path: 'c.ts' },
  ];

  function setup(tabs = sampleTabs, chips = sampleChips) {
    TestBed.configureTestingModule({ imports: [SessionTabs] });
    const fixture = TestBed.createComponent(SessionTabs);
    fixture.componentRef.setInput('tabs', tabs);
    fixture.componentRef.setInput('fileChips', chips);
    fixture.detectChanges();
    return fixture;
  }

  function menuButtons(el: HTMLElement): HTMLButtonElement[] {
    return Array.from(el.querySelectorAll('.tab-context-menu .menu-item'));
  }

  function rightClick(target: Element): MouseEvent {
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 48,
      clientY: 48,
    });
    target.dispatchEvent(event);
    return event;
  }

  it('opens a chip-scoped menu on right-click and prevents the native browser menu', () => {
    const fixture = setup();
    const el = fixture.nativeElement as HTMLElement;
    const chips = el.querySelectorAll('.file-chip');

    const closeChip: string[] = [];
    const closeOtherChips: string[] = [];
    const closeChipsToRight: string[] = [];
    const closeAllChips: string[] = [];
    const closeTab: string[] = [];
    const closeAll: boolean[] = [];

    fixture.componentInstance.closeChip.subscribe((id) => closeChip.push(id));
    fixture.componentInstance.closeOtherChips.subscribe((id) => closeOtherChips.push(id));
    fixture.componentInstance.closeChipsToRight.subscribe((id) => closeChipsToRight.push(id));
    fixture.componentInstance.closeAllChips.subscribe((id) => closeAllChips.push(id));
    fixture.componentInstance.closeTab.subscribe((id) => closeTab.push(id));
    fixture.componentInstance.closeAll.subscribe(() => closeAll.push(true));

    // Middle chip: all 4 actions enabled and scoped to chips.
    const ev = rightClick(chips[1]!);
    fixture.detectChanges();
    expect(ev.defaultPrevented).toBe(true);
    const items = menuButtons(el);
    expect(items.map((b) => b.textContent?.trim())).toEqual([
      'Close',
      'Close Others',
      'Close to the Right',
      'Close All',
    ]);
    expect(items.every((b) => !b.disabled)).toBe(true);

    items[1]!.click();
    fixture.detectChanges();
    expect(closeOtherChips).toEqual(['mention:s1:b.ts']);

    rightClick(chips[1]!);
    fixture.detectChanges();
    menuButtons(el)[2]!.click();
    expect(closeChipsToRight).toEqual(['mention:s1:b.ts']);

    rightClick(chips[1]!);
    fixture.detectChanges();
    menuButtons(el)[0]!.click();
    expect(closeChip).toEqual(['mention:s1:b.ts']);

    rightClick(chips[1]!);
    fixture.detectChanges();
    menuButtons(el)[3]!.click();
    expect(closeAllChips).toEqual(['mention:s1:b.ts']);

    expect(closeTab).toEqual([]);
    expect(closeAll).toEqual([]);
  });

  it('disables Close to the Right on the last chip and Close Others on a single chip', () => {
    const fixture = setup();
    const el = fixture.nativeElement as HTMLElement;
    const chips = el.querySelectorAll('.file-chip');

    rightClick(chips[2]!);
    fixture.detectChanges();
    const items = menuButtons(el);
    expect(items[1]!.disabled).toBe(false);
    expect(items[2]!.disabled).toBe(true);

    fixture.componentRef.setInput('fileChips', [sampleChips[0]!]);
    fixture.detectChanges();
    rightClick(el.querySelector('.file-chip')!);
    fixture.detectChanges();
    const singleItems = menuButtons(el);
    expect(singleItems[1]!.disabled).toBe(true);
    expect(singleItems[2]!.disabled).toBe(true);
  });

  it('keeps main tab context menu scoped to tabs', () => {
    const fixture = setup();
    const el = fixture.nativeElement as HTMLElement;
    const tabItems = el.querySelectorAll('.tab-item');

    const closeAll: boolean[] = [];
    const closeAllChips: string[] = [];
    fixture.componentInstance.closeAll.subscribe(() => closeAll.push(true));
    fixture.componentInstance.closeAllChips.subscribe((id) => closeAllChips.push(id));

    rightClick(tabItems[1]!);
    fixture.detectChanges();
    const items = menuButtons(el);
    expect(items[2]!.disabled).toBe(true);
    items[3]!.click();

    expect(closeAll).toEqual([true]);
    expect(closeAllChips).toEqual([]);
  });
});
