import { InjectionToken, type Type } from '@angular/core';

/** Resolves the lazy-loaded editable CodeMirror surface component class. */
export type CodeEditorLoader = () => Promise<Type<unknown>>;

/**
 * Lazy injection seam for `CodeEditorSurface`.
 * Keeps CodeMirror 6 out of the initial bundle and lets specs inject a
 * lightweight fake surface under jsdom.
 */
export const CODE_EDITOR_LOADER = new InjectionToken<CodeEditorLoader>(
  'CODE_EDITOR_LOADER',
  {
    providedIn: 'root',
    factory: () => () =>
      import('./code-editor-surface').then(
        (module) => module.CodeEditorSurface,
      ),
  },
);
