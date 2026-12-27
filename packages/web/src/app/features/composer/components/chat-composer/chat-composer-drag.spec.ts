import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import type { CodePin } from '@shared/domain/pin';
import {
  setWorkspaceDragData,
  type WorkspaceDragItem,
} from '@shared/domain/workspace-drag';
import { ChatComposer } from './chat-composer';
import type { PinNoteEditRequest } from '../../models/composer.models';

function createDragEvent(
  type: string,
  item: WorkspaceDragItem,
  options: { shiftKey?: boolean } = {},
): DragEvent {
  const store = new Map<string, string>();
  const dataTransfer = {
    effectAllowed: 'none',
    dropEffect: 'none',
    files: [] as unknown as FileList,
    get types() {
      return [...store.keys()];
    },
    setData(mime: string, value: string) {
      store.set(mime, value);
    },
    getData(mime: string) {
      return store.get(mime) ?? '';
    },
  } as unknown as DataTransfer;

  setWorkspaceDragData(dataTransfer, item);

  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  Object.defineProperty(event, 'shiftKey', { value: Boolean(options.shiftKey) });
  return event;
}

describe('ChatComposer workspace drag-and-drop', () => {
  it('shows drop hint on dragover and emits workspaceItemDropped on default drop', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('workspaceCwd', '/repo');
    fixture.detectChanges();

    const dropped: WorkspaceDragItem[] = [];
    fixture.componentInstance.workspaceItemDropped.subscribe((item) =>
      dropped.push(item),
    );

    const card = fixture.nativeElement.querySelector(
      '.composer-card',
    ) as HTMLElement;
    const item: WorkspaceDragItem = {
      path: 'packages/core/src/session/reconcile.ts',
      kind: 'file',
      cwd: '/repo',
    };

    card.dispatchEvent(createDragEvent('dragover', item));
    fixture.detectChanges();
    expect(card.classList.contains('drag-over')).toBe(true);
    expect(card.querySelector('.composer-drop-hint')?.textContent).toContain(
      'Drop to pin & annotate',
    );

    card.dispatchEvent(createDragEvent('drop', item));
    fixture.detectChanges();
    expect(card.classList.contains('drag-over')).toBe(false);
    expect(dropped).toEqual([item]);
  });

  it('inserts an inline @mention at cursor on Shift+drop for files and directories', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('workspaceCwd', '/repo');
    fixture.detectChanges();

    const dropped: WorkspaceDragItem[] = [];
    fixture.componentInstance.workspaceItemDropped.subscribe((item) =>
      dropped.push(item),
    );

    const card = fixture.nativeElement.querySelector(
      '.composer-card',
    ) as HTMLElement;
    const dirItem: WorkspaceDragItem = {
      path: 'packages/core/src/session',
      kind: 'dir',
      cwd: '/repo',
    };

    card.dispatchEvent(createDragEvent('dragover', dirItem, { shiftKey: true }));
    fixture.detectChanges();
    expect(card.classList.contains('drag-mention')).toBe(true);
    expect(card.querySelector('.composer-drop-hint')?.textContent).toContain(
      '@mention',
    );

    card.dispatchEvent(createDragEvent('drop', dirItem, { shiftKey: true }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(dropped).toEqual([]);
    const textarea = fixture.nativeElement.querySelector(
      'textarea.prompt-input',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('@packages/core/src/session/ ');
  });

  it('renders file and directory pin chips with file icons, note action, and appropriate click handlers', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    const filePin: CodePin = {
      id: 'pin-1',
      sessionId: 's1',
      cwd: '/repo',
      path: 'packages/core/src/session/reconcile.ts',
      kind: 'file',
    };
    const dirPin: CodePin = {
      id: 'pin-2',
      sessionId: 's1',
      cwd: '/repo',
      path: 'packages/core/src/session',
      kind: 'dir',
      note: 'Check this folder',
    };
    fixture.componentRef.setInput('pinnedCodes', [filePin, dirPin]);
    fixture.detectChanges();

    const opened: CodePin[] = [];
    const noteEdits: PinNoteEditRequest[] = [];
    fixture.componentInstance.openPinFile.subscribe((pin) => opened.push(pin));
    fixture.componentInstance.editPinNote.subscribe((req) =>
      noteEdits.push(req),
    );

    const chips = Array.from(
      fixture.nativeElement.querySelectorAll('.chip-pinned-code'),
    ) as HTMLElement[];
    expect(chips).toHaveLength(2);
    expect(chips[0]?.querySelector('.chip-name')?.textContent).toBe(
      'reconcile.ts',
    );
    expect(chips[0]?.querySelector('.chip-pin-span')).toBeNull();
    expect(chips[0]?.querySelector('app-file-icon')).not.toBeNull();

    expect(chips[1]?.querySelector('.chip-name')?.textContent).toBe('session/');
    expect(chips[1]?.querySelector('.chip-pin-note-btn.has-note')).not.toBeNull();

    (chips[0]?.querySelector('.chip-live-body') as HTMLButtonElement).click();
    expect(opened).toEqual([filePin]);

    (chips[1]?.querySelector('.chip-live-body') as HTMLButtonElement).click();
    expect(opened).toEqual([filePin]);
    expect(noteEdits.map((r) => r.pin.id)).toEqual(['pin-2']);
  });
});
