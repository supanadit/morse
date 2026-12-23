import { Component, input, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { parseComposerCodeBlocks } from '../../utils/composer-code-blocks';
import { ChatComposer, type CodeBlockEditRequest } from '../chat-composer/chat-composer';
import { CODE_EDITOR_LOADER } from './code-editor-loader';
import {
  CodeEditorModal,
  type CodeEditorApplyEvent,
} from './code-editor-modal';
import type { CodeEditorCursor } from './code-editor-surface';

@Component({
  selector: 'app-fake-code-editor-surface',
  standalone: true,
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

describe('CodeEditorModal & ChatComposer CodeLens integration', () => {
  it('mounts the lazy editor surface, guards unsaved discard, and emits apply', async () => {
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

  it('renders a CodeLens chip per closed fenced block in ChatComposer and applies edits back', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('scopeId', 'code-lens-test');

    const requests: CodeBlockEditRequest[] = [];
    fixture.componentInstance.openCodeBlockEditor.subscribe((req) =>
      requests.push(req),
    );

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
    expect(requests).toHaveLength(1);
    expect(requests[0]?.block.code).toBe('function demo() {\nreturn 1;\n}');

    fixture.componentInstance.applyCodeBlockEdit(
      requests[0]!.block,
      'function demo() {\n  return 2;\n}',
      'js',
    );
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
});
