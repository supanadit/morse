import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { PromptTabsService } from '@features/prompts/services/prompt-tabs.service';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';
import { PromptInspector } from './prompt-inspector';

const storeStub = {
  templates: () => [],
  discover: async () => [],
  parse: async () => null,
};

async function setup(body: string, argNames: string[]) {
  await TestBed.configureTestingModule({
    imports: [PromptInspector],
    providers: [{ provide: PromptTemplatesService, useValue: storeStub }],
  }).compileComponents();

  const tabs = TestBed.inject(PromptTabsService);
  const tab = tabs.openTemplate({
    id: 'global:audit',
    name: 'audit',
    args: argNames.map((name) => ({
      name,
      label: name,
      required: true,
      position: 1,
    })),
    body,
    source: 'morse',
    scope: 'global',
    editable: true,
  });

  const fixture = TestBed.createComponent(PromptInspector);
  fixture.componentRef.setInput('tab', tab);
  fixture.detectChanges();
  return { fixture, tabs, tab, el: fixture.nativeElement as HTMLElement };
}

describe('PromptInspector unused arguments', () => {
  it('marks arguments not referenced in the body and lets the user delete them', async () => {
    const { fixture, tabs, tab, el } = await setup('Hello {{name}}', [
      'name',
      'unused',
    ]);

    expect(el.querySelectorAll('.pi-arg-card.unused').length).toBe(1);
    expect(el.querySelector('.pi-pill.unused')?.textContent).toContain(
      '1 unused',
    );
    expect(el.querySelector('.pi-arg-unused')?.textContent).toContain(
      '{{unused}}',
    );

    const removeUnused = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.pi-mini-btn'),
    ).find((btn) => btn.textContent?.trim() === 'Remove unused');
    expect(removeUnused).toBeDefined();
    removeUnused!.click();
    fixture.componentRef.setInput('tab', tabs.getTab(tab.id));
    fixture.detectChanges();

    expect(tabs.getTab(tab.id)?.draft.args.map((a) => a.name)).toEqual(['name']);
    expect(el.querySelector('.pi-arg-card.unused')).toBeNull();
  });

  it('tells the user about unused arguments when Sync finds no placeholders', async () => {
    const { fixture, el } = await setup('No placeholders here', ['name']);

    const syncBtn = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.pi-mini-btn'),
    ).find((btn) => btn.textContent?.trim() === 'Sync');
    expect(syncBtn).toBeDefined();
    syncBtn!.click();
    fixture.detectChanges();

    const notice = el.querySelector('.pi-alert.info');
    expect(notice?.textContent).toContain('recommended to delete');
    expect(notice?.textContent).toContain('name');
  });
});
