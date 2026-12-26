import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  PaneResizeDirective,
  type PaneResizeDelta,
} from './pane-resize.directive';

@Component({
  imports: [PaneResizeDirective],
  template: `
    <div
      class="handle"
      appPaneResize
      [resizeDisabled]="disabled()"
      [resizeButton]="button()"
      (resizeStart)="starts = starts + 1"
      (resizeDelta)="deltas.push($event)"
      (resizeEnd)="ends = ends + 1"
      (resizeReset)="resets = resets + 1"
    ></div>
  `,
})
class TestHostComponent {
  readonly disabled = signal(false);
  readonly button = signal<number | null>(0);
  starts = 0;
  deltas: PaneResizeDelta[] = [];
  ends = 0;
  resets = 0;
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  init: PointerEventInit = {},
): void {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperties(event, {
    clientX: { value: init.clientX ?? 0 },
    clientY: { value: init.clientY ?? 0 },
    button: { value: init.button ?? 0 },
  });
  target.dispatchEvent(event);
}

describe('PaneResizeDirective', () => {
  it('emits start, delta, and end during a drag and stops listening after pointerup', () => {
    const fixture = TestBed.createComponent(TestHostComponent);
    fixture.detectChanges();
    const host = fixture.componentInstance;
    const handle = fixture.nativeElement.querySelector('.handle') as HTMLElement;

    dispatchPointer(handle, 'pointerdown', { clientX: 100, clientY: 200, button: 0 });
    dispatchPointer(window, 'pointermove', { clientX: 140, clientY: 170 });
    dispatchPointer(window, 'pointerup');
    dispatchPointer(window, 'pointermove', { clientX: 200, clientY: 100 });

    expect(host.starts).toBe(1);
    expect(host.deltas).toHaveLength(1);
    expect(host.deltas[0]?.deltaX).toBe(40);
    expect(host.deltas[0]?.deltaY).toBe(-30);
    expect(host.ends).toBe(1);
  });

  it('cleans up on pointercancel and ignores non-matching button or disabled state', () => {
    const fixture = TestBed.createComponent(TestHostComponent);
    fixture.detectChanges();
    const host = fixture.componentInstance;
    const handle = fixture.nativeElement.querySelector('.handle') as HTMLElement;

    dispatchPointer(handle, 'pointerdown', { button: 2 });
    expect(host.starts).toBe(0);

    dispatchPointer(handle, 'pointerdown', { clientX: 10, clientY: 10, button: 0 });
    dispatchPointer(window, 'pointercancel');
    expect(host.starts).toBe(1);
    expect(host.ends).toBe(1);

    host.disabled.set(true);
    fixture.detectChanges();
    dispatchPointer(handle, 'pointerdown', { button: 0 });
    handle.dispatchEvent(new MouseEvent('dblclick'));
    expect(host.starts).toBe(1);
    expect(host.resets).toBe(0);
  });

  it('emits resizeReset on dblclick when enabled', () => {
    const fixture = TestBed.createComponent(TestHostComponent);
    fixture.detectChanges();
    const host = fixture.componentInstance;
    const handle = fixture.nativeElement.querySelector('.handle') as HTMLElement;

    handle.dispatchEvent(new MouseEvent('dblclick'));
    expect(host.resets).toBe(1);
  });
});
