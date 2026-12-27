import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { CodeBlockModalService } from '@features/editor/services/code-block-modal.service';
import { parseComposerCodeBlocks } from '@features/editor/utils/composer-code-blocks';
import { ChatComposer } from '@features/composer/components/chat-composer/chat-composer';
import { PinAnnotation } from '@features/workspace/components/pin-annotation/pin-annotation';
import { CODE_EDITOR_LOADER } from './code-editor-loader';
import { CodeEditorModal } from './code-editor-modal';
import type { CodeEditorApplyEvent } from '@features/editor/models/editor.models';
import type { CodeEditorCursor } from './code-editor-surface';

@Component({
  selector: 'app-fake-code-editor-surface',
  template: `
    <textarea
      class="fake-ce-input"
      [value]="code()"
      (input)="onInput($event)"
    ></textarea>
  `,
})
class FakeCodeEditorSurface {
  readonly code = input.required<string>();
  readonly language = input<string>('');
  readonly tabSize = input<number>(2);
  readonly wrap = input<boolean>(false);

  readonly codeChange = output<string>();
  readonly cursorChange = output<CodeEditorCursor>();
  readonly applyShortcut = output<void>();

  protected onInput(event: Event): void {
    const val = (event.target as HTMLTextAreaElement).value;
    this.codeChange.emit(val);
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('CodeEditorModal & shared MarkdownEditor integration', () => {
  it('mounts the lazy editor surface, auto-selects fence language, guards unsaved discard, and emits apply', async () => {
    await TestBed.configureTestingModule({
      imports: [CodeEditorModal],
      providers: [
        {
          provide: CODE_EDITOR_LOADER,
          useValue: () => Promise.resolve(FakeCodeEditorSurface),
        },
      ],
    }).compileComponents();

    const [block] = parseComposerCodeBlocks('``` typescript\nconst a = 1;\n```');
    expect(block).toBeDefined();

    const fixture = TestBed.createComponent(CodeEditorModal);
    fixture.componentRef.setInput('block', block!);
    fixture.componentRef.setInput('totalBlocks', 1);

    const applied: CodeEditorApplyEvent[] = [];
    let dismissed = 0;
    fixture.componentInstance.apply.subscribe((e) => applied.push(e));
    fixture.componentInstance.dismiss.subscribe(() => {
      dismissed += 1;
    });

    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const selectInitial = el.querySelector<HTMLSelectElement>('.ce-lang-select');
    expect(selectInitial?.value).toBe('ts');
    expect(selectInitial?.selectedOptions[0]?.textContent?.trim()).toBe(
      'TypeScript (ts)',
    );
    const inputEl = el.querySelector<HTMLTextAreaElement>('.fake-ce-input');
    expect(inputEl).not.toBeNull();
    expect(inputEl?.value).toBe('const a = 1;');

    // Normalized `typescript` -> `ts` should NOT mark the editor dirty initially.
    expect(el.querySelector('.ce-dirty-dot')).toBeNull();

    // Edit code inside surface.
    inputEl!.value = 'function run() {\n  return 42;\n}';
    inputEl!.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('.ce-dirty-dot')).not.toBeNull();

    // First cancel click asks for discard confirmation instead of losing edits.
    const cancelBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.ce-btn')).find(
      (btn) => btn.textContent?.includes('Cancel'),
    );
    cancelBtn?.click();
    fixture.detectChanges();
    expect(dismissed).toBe(0);
    expect(el.querySelector('.ce-discard-bar')).not.toBeNull();

    // Keep editing clears the discard bar.
    const keepBtn = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.ce-discard-bar button'),
    ).find((btn) => btn.textContent?.includes('Keep editing'));
    keepBtn?.click();
    fixture.detectChanges();
    expect(el.querySelector('.ce-discard-bar')).toBeNull();

    // Switch language to Python and Apply.
    const select = el.querySelector<HTMLSelectElement>('.ce-lang-select');
    expect(select).not.toBeNull();
    select!.value = 'py';
    select!.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const applyBtn = el.querySelector<HTMLButtonElement>('.ce-btn.primary');
    applyBtn?.click();
    fixture.detectChanges();

    expect(applied).toEqual([
      {
        code: 'function run() {\n  return 42;\n}',
        language: 'py',
      },
    ]);
  });

  it('opens the shared modal from ChatComposer CodeLens chip and applies edits back', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const modalService = TestBed.inject(CodeBlockModalService);
    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('scopeId', 'code-lens-test');
    fixture.detectChanges();

    const initialDraft = [
      'Cek kode ini:',
      '```ts',
      'function demo() {',
      'return 1;',
      '}',
      '```',
    ].join('\n');
    fixture.componentInstance.seedDraft(initialDraft);
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const chips = el.querySelectorAll<HTMLButtonElement>('.fence-lens-chip');
    expect(chips.length).toBe(1);
    expect(chips[0]?.textContent).toContain('Edit ts');
    expect(chips[0]?.textContent).toContain('3L');

    chips[0]?.click();
    fixture.detectChanges();
    expect(modalService.isOpen()).toBe(true);
    expect(modalService.active()?.block.code).toBe(
      'function demo() {\nreturn 1;\n}',
    );

    modalService.apply({
      code: 'function demo() {\n  return 2;\n}',
      language: 'js',
    });
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const ta = el.querySelector<HTMLTextAreaElement>('textarea.prompt-input');
    expect(ta?.value).toBe(
      [
        'Cek kode ini:',
        '```js',
        'function demo() {',
        '  return 2;',
        '}',
        '```',
      ].join('\n'),
    );
  });

  it('reuses MarkdownEditor in PinAnnotation with CodeLens chip and keeps popover open while modal is active', async () => {
    await TestBed.configureTestingModule({
      imports: [PinAnnotation],
    }).compileComponents();

    const modalService = TestBed.inject(CodeBlockModalService);
    const fixture = TestBed.createComponent(PinAnnotation);
    fixture.componentRef.setInput('anchor', {
      top: 100,
      left: 100,
      width: 60,
      height: 24,
    });
    fixture.componentRef.setInput('target', {
      path: 'src/app.ts',
      range: 'L10-20',
    });
    fixture.componentRef.setInput(
      'note',
      'Contoh perbaikan:\n```ts\nconst ok = false;\n```',
    );

    const saved: string[] = [];
    let dismissed = 0;
    fixture.componentInstance.save.subscribe((v) => saved.push(v));
    fixture.componentInstance.dismiss.subscribe(() => {
      dismissed += 1;
    });

    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const chip = el.querySelector<HTMLButtonElement>('.fence-lens-chip');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('Edit ts');

    // Open shared Code Editor Modal from inside PinAnnotation.
    chip?.click();
    fixture.detectChanges();
    expect(modalService.isOpen()).toBe(true);

    // Escape and outside clicks must NOT dismiss PinAnnotation while modal is open.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(dismissed).toBe(0);

    // Applying from modal updates PinAnnotation's note and preserves the popover.
    modalService.apply({ code: 'const ok = true;', language: 'js' });
    fixture.detectChanges();
    await flushMicrotasks();
    fixture.detectChanges();

    const saveBtn = el.querySelector<HTMLButtonElement>('.ann-btn.primary');
    saveBtn?.click();
    fixture.detectChanges();

    expect(saved).toEqual(['Contoh perbaikan:\n```js\nconst ok = true;\n```']);
  });

  it('emits editPinNote when clicking the note button on a pinned code chip in ChatComposer', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('scopeId', 'pin-chip-note-test');
    fixture.componentRef.setInput('pinnedCodes', [
      {
        id: 'pin-1',
        sessionId: 'pin-chip-note-test',
        cwd: '/repo',
        path: 'src/app.ts',
        startLine: 10,
        endLine: 20,
        note: 'existing note',
        createdAt: 1,
      },
    ]);

    const requests: Array<{ pinId: string; note?: string }> = [];
    fixture.componentInstance.editPinNote.subscribe((req) =>
      requests.push({ pinId: req.pin.id, note: req.pin.note }),
    );
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const noteBtn = el.querySelector<HTMLButtonElement>('.chip-pin-note-btn');
    expect(noteBtn).not.toBeNull();
    expect(noteBtn?.classList.contains('has-note')).toBe(true);
    noteBtn?.click();

    expect(requests).toEqual([{ pinId: 'pin-1', note: 'existing note' }]);
  });
});
