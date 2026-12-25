export type StreamJsonUserContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: string;
        data: string;
      };
    };

export interface StreamJsonUserMessage {
  type: 'user';
  message: {
    role: 'user';
    content: string | StreamJsonUserContentBlock[];
  };
}

export interface StreamJsonRecord {
  type: string;
  subtype?: string;
  session_id?: string;
  [key: string]: unknown;
}
