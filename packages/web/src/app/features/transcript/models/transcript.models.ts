import type { SessionMessage } from '@morse/protocol';

export interface TranscriptFileOpenEvent {
  cwd: string;
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface TranscriptEditSubmitEvent {
  message: SessionMessage;
  text: string;
}
