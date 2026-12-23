import {
  Component,
  input,
  output,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { describe, expect, it } from 'vitest';
import type { DiffViewMode } from '@morse/protocol';
import { CodePinsService } from '../../services/code-pins.service';
import {
  WorkspaceTabsService,
  type FileTabState,
} from '../../services/workspace-tabs.service';
import type { CodePin, PinRangeRequest } from '../../utils/pin';
import { CODE_VIEWER_LOADER } from '../code-viewer/code-viewer-loader';
import { FilePreview } from './file-preview';

@Component({
  selector: 'app-fake-code-viewer',
  standalone: true,
  template: '<div class="fake-viewer">{{ path() }}:{{ mode() }}</div>',
})
class FakeCodeViewer {
  readonly text = input.required<string>();
  readonly path = input.required<string>();
  readonly mode = input<DiffViewMode>('file');
  readonly diff = input<string | undefined>(undefined);
  readonly line = input<number | undefined>(undefined);
  readonly endLine = input<number | undefined>(undefined);
  readonly focusNonce = input<number>(0);
  readonly initialScrollTop = input<number | undefined>(undefined);
  readonly pins = input<readonly CodePin[]>([]);

  readonly pinRequested = output<PinRangeRequest>();
  readonly noteEdited = output<{ id: string; note: string }>();
  readonly unpinned = output<{ id: string }>();
  readonly selectionChanged = output<PinRangeRequest | null>();
  readonly scrollTopChanged = output<number>();

  cleared = false;
  clearSelection(): void {
    this.cleared = true;
  }
}

function makeTab(overrides: Partial<FileTabState> = {}): FileTabState {
  return {
    id: 'file:/repo::src/index.ts',
    cwd: '/repo',
    path: 'src/index.ts',
    title: 'index.ts',
    language: 'typescript',
    content: 'export const a = 1;\nexport const b = 2;\n',
    size: 40,
    binary: false,
    truncated: false,
    loading: false,
    diffLoading: false,
    mode: 'file',
    focusNonce: 0,
    ...overrides,
  };
}

describe('FilePreview', () => {
  it('mounts the lazy viewer, wires pins/notes/unpin, and shows binary fallback', async () => {
    await TestBed.configureTestingModule({
      imports: [FilePreview],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CODE_VIEWER_LOADER,
          useValue: () => Promise.resolve(FakeCodeViewer),
        },
      ],
    }).compileComponents();

    const pinsService = TestBed.inject(CodePinsService);
    const tabsService = TestBed.inject(WorkspaceTabsService);
    const fixture = TestBed.createComponent(FilePreview);
    fixture.componentRef.setInput('tab', makeTab());
    await fixture.whenStable();
    fixture.detectChanges();

    const hostText = fixture.nativeElement.textContent as string;
    expect(hostText).toContain('src/index.ts');
    expect(hostText).toContain('typescript');
    expect(hostText).toContain('src/index.ts:file');

    // Pin selection via header button flow
    const comp = fixture.componentInstance as unknown as {
      pendingPin: { set(v: PinRangeRequest | null): void };
      pinPending(): void;
    };
    comp.pendingPin.set({ startLine: 1, endLine: 2, text: 'const a = 1;' });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Pin L1-2');
    comp.pinPending();
    expect(pinsService.pins()).toHaveLength(1);
    expect(pinsService.pins()[0]?.path).toBe('src/index.ts');

    // Update note, open pins popover, and remove from popover
    const pinId = pinsService.pins()[0]!.id;
    pinsService.updateNote(pinId, 'Check this');
    expect(pinsService.pins()[0]?.note).toBe('Check this');
    fixture.detectChanges();

    const rangeBtn = fixture.nativeElement.querySelector(
      '.fp-range-btn',
    ) as HTMLButtonElement;
    expect(rangeBtn.textContent?.trim()).toBe('1 pin');
    rangeBtn.click();
    fixture.detectChanges();

    const popover = fixture.nativeElement.querySelector(
      '.fp-pins-popover',
    ) as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('L1-2');
    expect(popover.textContent).toContain('Check this');

    const delBtn = popover.querySelector('.fp-pin-del') as HTMLButtonElement;
    delBtn.click();
    fixture.detectChanges();
    expect(pinsService.pins()).toHaveLength(0);
    expect(fixture.nativeElement.querySelector('.fp-pins-popover')).toBeNull();

    // Binary file state hides viewer and shows hint
    fixture.componentRef.setInput('tab', makeTab({ binary: true, content: '' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Binary file');
    expect(tabsService).toBeDefined();
  });
});
