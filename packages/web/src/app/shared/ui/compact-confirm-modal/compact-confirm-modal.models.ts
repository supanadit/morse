export interface CompactConfirmRequest {
  readonly instructions?: string;
  readonly engineName: string;
  readonly method: 'acp' | 'native' | 'relay';
  readonly methodLabel: string;
}
