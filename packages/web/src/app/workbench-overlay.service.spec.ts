import { TestBed } from '@angular/core/testing';
import { WorkbenchOverlayService } from './workbench-overlay.service';

describe('WorkbenchOverlayService', () => {
  let service: WorkbenchOverlayService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(WorkbenchOverlayService);
  });

  it('tracks open/close transitions and clears seed queries on close', () => {
    expect(service.hasAnyOverlay(false)).toBe(false);

    service.openCommandPalette('git');
    expect(service.paletteOpen()).toBe(true);
    expect(service.paletteInitialQuery()).toBe('git');
    expect(service.hasAnyOverlay(false)).toBe(true);

    service.closeCommandPalette();
    expect(service.paletteOpen()).toBe(false);
    expect(service.paletteInitialQuery()).toBe('');

    service.openFindInFiles('todo', 'src');
    expect(service.findInFilesOpen()).toBe(true);
    expect(service.findInFilesInitialQuery()).toBe('todo');
    expect(service.findInFilesInitialDir()).toBe('src');

    service.closeFindInFiles();
    expect(service.findInFilesOpen()).toBe(false);
    expect(service.findInFilesInitialQuery()).toBe('');
  });

  it('enforces Escape priority stack and blocks drawer fallback on self-managed modals', () => {
    expect(service.handleEscape(false)).toBe('none');
    expect(service.handleEscape(true)).toBe('blocked');

    service.openImagePreview({ src: 'a.png', name: 'a.png' });
    service.openKeysModal();
    service.openCommandPalette();

    expect(service.handleEscape(false)).toBe('closed');
    expect(service.paletteOpen()).toBe(false);
    expect(service.keysModalOpen()).toBe(true);

    expect(service.handleEscape(false)).toBe('closed');
    expect(service.keysModalOpen()).toBe(false);
    expect(service.previewingImage()).not.toBeNull();

    service.openPinPreview({
      id: 'p1',
      kind: 'file',
      path: 'src/a.ts',
    });
    expect(service.handleEscape(false)).toBe('blocked');
    service.closePinPreview();

    expect(service.handleEscape(false)).toBe('closed');
    expect(service.previewingImage()).toBeNull();
  });

  it('blocks Escape when TUI modal is active', () => {
    service.openCommandPalette();
    service.openTuiModal({
      engineId: 'opencode',
      actionId: 'diff',
      title: 'Diff',
    });
    expect(service.handleEscape(false)).toBe('blocked');
    expect(service.paletteOpen()).toBe(true);
  });
});
