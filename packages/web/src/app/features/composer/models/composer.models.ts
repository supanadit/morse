import type { PromptAttachment, PromptTemplate } from '@morse/protocol';
import type { PopoverAnchor } from '@shared/utils/popover-placement';
import type { CodePin } from '@shared/domain/pin';

export interface ComposerSubmitEvent {
  text: string;
  attachments: PromptAttachment[];
}

export interface PromptTemplateInvokeEvent {
  template: PromptTemplate;
  rawArgs?: string;
  attachments: PromptAttachment[];
  draftText: string;
  isStreaming: boolean;
}

export interface PinNoteEditRequest {
  readonly pin: CodePin;
  readonly anchor: PopoverAnchor;
}
