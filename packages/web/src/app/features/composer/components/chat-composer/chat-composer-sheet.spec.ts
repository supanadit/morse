import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineInfo } from '@morse/protocol';
import { ChatComposer } from './chat-composer';
import { ComposerControlsSheet } from './composer-controls-sheet';

const TEST_CAPABILITIES = {
  streaming: true,
  modes: true,
  models: true,
  resume: true,
  messageEdit: false,
  messageFork: false,
};

const TEST_ENGINES: EngineInfo[] = [
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'acp',
    available: true,
    capabilities: TEST_CAPABILITIES,
  },
  {
    id: 'pi',
    name: 'Pi',
    transport: 'acp',
    available: true,
    capabilities: TEST_CAPABILITIES,
  },
];

describe('ChatComposer mobile controls sheet loading state', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  async function setup() {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.componentRef.setInput('engines', TEST_ENGINES);
    fixture.componentRef.setInput('selectedEngineId', 'pi');
    fixture.componentRef.setInput('models', []);
    fixture.componentRef.setInput('modes', []);
    fixture.componentRef.setInput('thinkingLevels', []);
    fixture.componentRef.setInput('loadingModels', true);
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      openControlsSheet(): void;
      sheetModelFilter: { set(v: string): void };
    };
    comp.openControlsSheet();
    fixture.detectChanges();

    return { fixture, comp };
  }

  it('shows spinner and skeleton rows instead of "No models found" while loading an engine', async () => {
    const { fixture } = await setup();
    const el: HTMLElement = fixture.nativeElement;

    const status = el.querySelector('.sheet-loading');
    expect(status?.textContent).toContain('Loading Pi models & settings…');
    expect(el.querySelector('.sheet-label-status')?.textContent).toContain('Loading…');
    expect(el.querySelectorAll('.sheet-skeleton-row').length).toBe(4);
    expect(el.querySelector('.sheet-empty')).toBeNull();
    expect(el.querySelector('.controls-sheet-models')?.getAttribute('aria-busy')).toBe('true');
  });

  it('replaces the loading state once models, modes, and thinking levels arrive', async () => {
    const { fixture } = await setup();

    fixture.componentRef.setInput('loadingModels', false);
    fixture.componentRef.setInput('modes', [{ id: 'auto', label: 'Auto' }]);
    fixture.componentRef.setInput('thinkingLevels', [{ id: 'high', label: 'High' }]);
    fixture.componentRef.setInput('models', [{ id: 'claude', label: 'Claude' }]);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.sheet-loading')).toBeNull();
    expect(el.querySelector('.sheet-label-status')).toBeNull();
    expect(el.querySelector('.controls-sheet-models')?.getAttribute('aria-busy')).toBe('false');
    expect(el.querySelector('.sheet-model-item')?.textContent).toContain('Claude');
    expect(el.querySelectorAll('.sheet-segmented').length).toBe(2);
  });

  it('shows "No models available" or "No models found" only when not loading', async () => {
    const { fixture } = await setup();

    fixture.componentRef.setInput('loadingModels', false);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.sheet-loading')).toBeNull();
    expect(el.querySelector('.sheet-empty')?.textContent?.trim()).toBe('No models available');

    const sheet = fixture.debugElement.query(
      By.directive(ComposerControlsSheet),
    ).componentInstance as { modelFilter: { set(v: string): void } };
    sheet.modelFilter.set('missing');
    fixture.detectChanges();
    expect(el.querySelector('.sheet-empty')?.textContent?.trim()).toBe('No models found');
  });

  it('keeps existing models visible with an inline Engine status spinner while refetching', async () => {
    const { fixture } = await setup();

    fixture.componentRef.setInput('models', [{ id: 'claude', label: 'Claude' }]);
    fixture.componentRef.setInput('loadingModels', true);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.sheet-loading')).toBeNull();
    expect(el.querySelector('.sheet-label-status')?.textContent).toContain('Loading…');
    expect(el.querySelector('.sheet-model-item')?.hasAttribute('disabled')).toBe(true);
  });

  function dispatchPointer(
    target: EventTarget,
    type: 'pointerdown' | 'pointermove' | 'pointerup',
    clientY: number,
    pointerId = 1,
  ) {
    const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
    Object.defineProperty(event, 'clientY', { value: clientY });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    Object.defineProperty(event, 'pointerType', { value: 'touch' });
    Object.defineProperty(event, 'button', { value: 0 });
    target.dispatchEvent(event);
  }

  it('resizes the sheet when dragging the handle upward', async () => {
    const { fixture } = await setup();
    const el: HTMLElement = fixture.nativeElement;
    const sheet = el.querySelector('.controls-sheet') as HTMLElement;
    const handle = el.querySelector('.controls-sheet-handle-area') as HTMLElement;

    sheet.getBoundingClientRect = () =>
      ({ height: 500, top: 0, left: 0, right: 0, bottom: 500, width: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    dispatchPointer(handle, 'pointerdown', 300);
    fixture.detectChanges();
    expect(sheet.classList.contains('dragging')).toBe(true);

    dispatchPointer(window, 'pointermove', 200);
    fixture.detectChanges();
    expect(sheet.style.height).toBe('600px');

    dispatchPointer(window, 'pointerup', 200);
    fixture.detectChanges();
    expect(sheet.classList.contains('dragging')).toBe(false);
    expect(el.querySelector('.controls-sheet')).not.toBeNull();
    expect(sheet.style.height).toBe('600px');
  });

  it('closes the sheet when dragged down past the close threshold', async () => {
    const { fixture, comp } = await setup();
    const el: HTMLElement = fixture.nativeElement;
    const sheet = el.querySelector('.controls-sheet') as HTMLElement;
    const handle = el.querySelector('.controls-sheet-handle-area') as HTMLElement;

    sheet.getBoundingClientRect = () =>
      ({ height: 500, top: 0, left: 0, right: 0, bottom: 500, width: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    dispatchPointer(handle, 'pointerdown', 200);
    dispatchPointer(window, 'pointermove', 520);
    fixture.detectChanges();
    expect(sheet.style.transform).toContain('translateY(');

    dispatchPointer(window, 'pointerup', 520);
    fixture.detectChanges();
    expect(el.querySelector('.controls-sheet')).toBeNull();

    comp.openControlsSheet();
    fixture.detectChanges();
    const reopened = el.querySelector('.controls-sheet') as HTMLElement;
    expect(reopened.style.height).toBe('');
    expect(reopened.style.transform).toBe('');
  });

  it('does not start dragging when pressing the close button', async () => {
    const { fixture } = await setup();
    const el: HTMLElement = fixture.nativeElement;
    const sheet = el.querySelector('.controls-sheet') as HTMLElement;
    const closeBtn = el.querySelector('.controls-sheet-close') as HTMLElement;

    dispatchPointer(closeBtn, 'pointerdown', 200);
    fixture.detectChanges();
    expect(sheet.classList.contains('dragging')).toBe(false);
  });
});
