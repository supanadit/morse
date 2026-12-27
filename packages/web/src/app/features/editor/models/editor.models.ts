export interface CodeEditorApplyEvent {
  readonly code: string;
  /** Defined only when the user changed the language selector. */
  readonly language?: string;
}
