import { InjectionToken, type Type } from '@angular/core';

/** Resolves the CodeMirror viewer component class in its own lazy chunk. */
export type CodeViewerLoader = () => Promise<Type<unknown>>;

/**
 * Lazy injection seam for `CodeViewer`.
 * Keeps CodeMirror out of the initial bundle and lets specs inject a lightweight
 * fake component (since `EditorView` needs DOM layout APIs jsdom lacks).
 */
export const CODE_VIEWER_LOADER = new InjectionToken<CodeViewerLoader>(
  'CODE_VIEWER_LOADER',
  {
    providedIn: 'root',
    factory: () => () =>
      import('./code-viewer').then((module) => module.CodeViewer),
  },
);
