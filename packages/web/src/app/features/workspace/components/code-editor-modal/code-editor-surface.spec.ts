import { TestBed } from '@angular/core/testing';
import { EditorView } from '@codemirror/view';
import { beforeEach, describe, expect, it } from 'vitest';
import { CodeEditorSurface } from './code-editor-surface';

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('CodeEditorSurface', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CodeEditorSurface],
    }).compileComponents();
  });

  it('emits codeChange for user edits but not for external code sync', async () => {
    const fixture = TestBed.createComponent(CodeEditorSurface);
    fixture.componentRef.setInput('code', 'alpha');
    fixture.detectChanges();
    await flush();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const content = el.querySelector<HTMLElement>('.cm-content');
    expect(content).not.toBeNull();
    const view = EditorView.findFromDOM(content!);
    expect(view).not.toBeNull();

    const emitted: string[] = [];
    fixture.componentInstance.codeChange.subscribe((code: string) =>
      emitted.push(code),
    );

    view!.dispatch({ changes: { from: 0, insert: 'x' } });
    expect(emitted).toEqual(['xalpha']);

    fixture.componentRef.setInput('code', 'beta');
    fixture.detectChanges();
    await flush();

    expect(emitted).toEqual(['xalpha']);
    expect(view!.state.doc.toString()).toBe('beta');
  });
});
