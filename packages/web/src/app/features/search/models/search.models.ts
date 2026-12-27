export interface OpenSearchMatchEvent {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly keepOpen: boolean;
}
