import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { PromptTabsService } from '@features/prompts/services/prompt-tabs.service';
import { PromptTemplatesService } from '@features/prompts/services/prompt-templates.service';
import { PromptEditor } from './prompt-editor';

describe('PromptEditor', () => {
  it('renders Markdown HTML in preview mode without mounting a code editor', async () => {
    await TestBed.configureTestingModule({
      imports: [PromptEditor],
      providers: [
        {
          provide: PromptTemplatesService,
          useValue: { parse: async () => null, save: async () => null, remove: async () => undefined },
        },
      ],
    }).compileComponents();

    const tabs = TestBed.inject(PromptTabsService);
    const tab = tabs.openTemplate({
      id: 'global:audit',
      name: 'audit',
      args: [],
      body: '# Heading\n\nSome **bold** text.',
      source: 'morse',
      scope: 'global',
      editable: true,
    });

    const fixture = TestBed.createComponent(PromptEditor);
    fixture.componentRef.setInput('tab', tab);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const previewBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.pe-modes button')).find(
      (btn) => btn.textContent?.trim() === 'Preview',
    );
    expect(previewBtn).toBeDefined();
    previewBtn!.click();
    fixture.detectChanges();

    const preview = el.querySelector<HTMLElement>('.pe-preview');
    expect(preview).not.toBeNull();
    expect(preview!.querySelector('h1')?.textContent).toBe('Heading');
    expect(preview!.querySelector('strong')?.textContent).toBe('bold');
    expect(el.querySelector('app-code-editor-surface')).toBeNull();
    expect(tabs.getTab(tab.id)?.draft.dirty).toBe(false);
  });
});
