import type { PromptAttachment, PromptTemplate } from '@morse/protocol';

export interface PendingPromptTemplateRequest {
  readonly template: PromptTemplate;
  readonly rawArgs?: string;
  readonly attachments: PromptAttachment[];
  readonly isStreaming: boolean;
}
