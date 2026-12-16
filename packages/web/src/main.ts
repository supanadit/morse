import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

// Reveal scrollbars only while an element is actively scrolling.
if (typeof document !== 'undefined') {
  const scrollTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  const SCROLL_HIDE_DELAY_MS = 850;

  document.addEventListener(
    'scroll',
    (event) => {
      const target =
        event.target instanceof Element
          ? event.target
          : document.documentElement;
      if (!target) {
        return;
      }
      target.classList.add('is-scrolling');
      const existing = scrollTimers.get(target);
      if (existing !== undefined) {
        clearTimeout(existing);
      }
      scrollTimers.set(
        target,
        setTimeout(() => {
          target.classList.remove('is-scrolling');
          scrollTimers.delete(target);
        }, SCROLL_HIDE_DELAY_MS),
      );
    },
    { capture: true, passive: true },
  );
}

bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
