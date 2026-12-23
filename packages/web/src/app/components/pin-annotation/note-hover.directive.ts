import {
  ApplicationRef,
  type ComponentRef,
  Directive,
  ElementRef,
  EnvironmentInjector,
  HostListener,
  type OnDestroy,
  createComponent,
  inject,
  input,
} from '@angular/core';
import { NoteHover } from './note-hover';

/**
 * Displays a floating `app-note-hover` Markdown preview while hovering over the
 * host element when `appNoteHover` is non-empty.
 */
@Directive({
  selector: '[appNoteHover]',
  standalone: true,
})
export class NoteHoverDirective implements OnDestroy {
  readonly appNoteHover = input<string | undefined>(undefined);

  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly appRef = inject(ApplicationRef);
  private readonly envInjector = inject(EnvironmentInjector);
  private hoverRef: ComponentRef<NoteHover> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  @HostListener('pointerenter')
  protected onEnter(): void {
    const note = (this.appNoteHover() ?? '').trim();
    if (!note) return;
    this.clearTimer();
    this.timer = setTimeout(() => this.show(note), 180);
  }

  @HostListener('pointerleave')
  @HostListener('click')
  protected onLeave(): void {
    this.hide();
  }

  ngOnDestroy(): void {
    this.hide();
  }

  private show(note: string): void {
    if (this.hoverRef) return;
    const rect = this.el.nativeElement.getBoundingClientRect();
    const ref = createComponent(NoteHover, {
      environmentInjector: this.envInjector,
    });
    ref.setInput('anchor', {
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    });
    ref.setInput('note', note);
    document.body.appendChild(ref.location.nativeElement);
    this.appRef.attachView(ref.hostView);
    this.hoverRef = ref;
  }

  private hide(): void {
    this.clearTimer();
    if (!this.hoverRef) return;
    this.appRef.detachView(this.hoverRef.hostView);
    this.hoverRef.destroy();
    this.hoverRef = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
