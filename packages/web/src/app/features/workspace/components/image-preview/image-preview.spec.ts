import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { ImagePreview } from './image-preview';

describe('ImagePreview', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('renders image, reports dimensions on load, and supports zoom and backdrop switches', async () => {
    await TestBed.configureTestingModule({
      imports: [ImagePreview],
    }).compileComponents();

    const fixture = TestBed.createComponent(ImagePreview);
    fixture.componentRef.setInput('src', '/api/workspace/file-raw?cwd=%2Frepo&path=logo.png');
    fixture.componentRef.setInput('name', 'logo.png');
    fixture.detectChanges();

    const img = fixture.nativeElement.querySelector('.ip-img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe(
      '/api/workspace/file-raw?cwd=%2Frepo&path=logo.png',
    );
    expect(img.getAttribute('alt')).toBe('logo.png');

    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 64 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 32 });
    img.dispatchEvent(new Event('load'));
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('64 × 32 px');
    expect(fixture.nativeElement.textContent).toContain('Fit');

    // Zoom in twice (from 1 -> 1.5 -> 2) and verify pixelated rendering on raster images
    const zoomInBtn = fixture.nativeElement.querySelector(
      'button[aria-label="Zoom in"]',
    ) as HTMLButtonElement;
    zoomInBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('150%');
    expect(img.classList.contains('pixelated')).toBe(false);

    zoomInBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('200%');
    expect(img.classList.contains('pixelated')).toBe(true);
    expect(img.style.width).toBe('128px');
    expect(img.style.height).toBe('64px');

    // Switch backdrop to Light
    const lightBtn = [...fixture.nativeElement.querySelectorAll('.ip-group button')].find(
      (btn: Element) => btn.textContent?.trim() === 'Light',
    ) as HTMLButtonElement;
    lightBtn.click();
    fixture.detectChanges();
    const viewport = fixture.nativeElement.querySelector('.ip-viewport') as HTMLElement;
    expect(viewport.getAttribute('data-backdrop')).toBe('light');
  });

  it('shows error state when image fails to decode', async () => {
    await TestBed.configureTestingModule({
      imports: [ImagePreview],
    }).compileComponents();

    const fixture = TestBed.createComponent(ImagePreview);
    fixture.componentRef.setInput('src', '/api/workspace/file-raw?cwd=%2Frepo&path=broken.png');
    fixture.componentRef.setInput('name', 'broken.png');
    fixture.detectChanges();

    const img = fixture.nativeElement.querySelector('.ip-img') as HTMLImageElement;
    img.dispatchEvent(new Event('error'));
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain(
      'Unable to render image preview.',
    );
    expect(fixture.nativeElement.querySelector('.ip-img')).toBeNull();
  });
});
