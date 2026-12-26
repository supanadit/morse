import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineInfo } from '@morse/protocol';
import { ChatComposer } from './chat-composer';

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
    const { fixture, comp } = await setup();

    fixture.componentRef.setInput('loadingModels', false);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.sheet-loading')).toBeNull();
    expect(el.querySelector('.sheet-empty')?.textContent?.trim()).toBe('No models available');

    comp.sheetModelFilter.set('missing');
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
});
