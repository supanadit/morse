import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PromptAttachment } from '@morse/protocol';
import { ChatComposer } from './chat-composer';

describe('ChatComposer image attachments', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('infers image/jpeg and rewrites data URL when file.type is empty', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      addFiles(files: File[]): Promise<void>;
      attachments(): PromptAttachment[];
    };

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const file = new File([bytes], 'photo.JPG', { type: '' });

    await comp.addFiles([file]);
    fixture.detectChanges();

    const atts = comp.attachments();
    expect(atts).toHaveLength(1);
    expect(atts[0]?.mimeType).toBe('image/jpeg');
    expect(atts[0]?.dataUrl?.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(fixture.nativeElement.querySelector('img.chip-thumb')).not.toBeNull();
  });

  it('normalizes non-standard image/jpg MIME type to image/jpeg', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      addFiles(files: File[]): Promise<void>;
      attachments(): PromptAttachment[];
    };

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const file = new File([bytes], 'photo.jpg', { type: 'image/jpg' });

    await comp.addFiles([file]);
    fixture.detectChanges();

    const atts = comp.attachments();
    expect(atts).toHaveLength(1);
    expect(atts[0]?.mimeType).toBe('image/jpeg');
    expect(atts[0]?.dataUrl?.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('shows a notice and skips attaching when an image exceeds 10 MB', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as {
      addFiles(files: File[]): Promise<void>;
      attachments(): PromptAttachment[];
      composerNotice(): string | null;
    };

    const file = new File(['x'], 'huge.jpeg', { type: 'image/jpeg' });
    Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 });

    await comp.addFiles([file]);
    fixture.detectChanges();

    expect(comp.attachments()).toHaveLength(0);
    expect(comp.composerNotice()).toContain('huge.jpeg');
    expect(comp.composerNotice()).toContain('10.0 MB');
    expect(fixture.nativeElement.querySelector('.composer-notice')).not.toBeNull();
  });

  it('falls back to arrayBuffer when FileReader fails with NotReadableError', async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComposer],
    }).compileComponents();

    const fixture = TestBed.createComponent(ChatComposer);
    fixture.detectChanges();

    const originalReadAsDataURL = FileReader.prototype.readAsDataURL;
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
      this: FileReader,
    ) {
      const err = new DOMException(
        'The requested file could not be read.',
        'NotReadableError',
      );
      Object.defineProperty(this, 'error', { value: err, configurable: true });
      queueMicrotask(() => {
        this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>);
      });
    });

    try {
      const comp = fixture.componentInstance as unknown as {
        addFiles(files: File[]): Promise<void>;
        attachments(): PromptAttachment[];
      };

      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
      const file = new File([bytes], 'recent.jpg', { type: 'image/jpeg' });
      await comp.addFiles([file]);
      fixture.detectChanges();

      const atts = comp.attachments();
      expect(atts).toHaveLength(1);
      expect(atts[0]?.mimeType).toBe('image/jpeg');
      expect(atts[0]?.dataUrl?.startsWith('data:image/jpeg;base64,')).toBe(true);
    } finally {
      FileReader.prototype.readAsDataURL = originalReadAsDataURL;
    }
  });
});
