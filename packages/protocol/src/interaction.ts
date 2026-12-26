export type InteractionKind = 'permission' | 'elicitation';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface ElicitationFieldOption {
  value: string;
  label: string;
  description?: string;
}

export type ElicitationFieldType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array';

export interface ElicitationField {
  name: string;
  title: string;
  description?: string;
  type: ElicitationFieldType;
  required?: boolean;
  defaultValue?: string | number | boolean | string[];
  options?: ElicitationFieldOption[];
  multiple?: boolean;
}

export interface PendingInteraction {
  id: string;
  sessionId: string;
  kind: InteractionKind;
  title: string;
  description?: string;
  toolCallId?: string;
  toolTitle?: string;
  toolKind?: string;
  rawInput?: unknown;
  options?: PermissionOption[];
  fields?: ElicitationField[];
  createdAt: string;
}

export type ElicitationAnswerValue = string | number | boolean | string[];

export type ResolveInteractionRequest =
  | {
      action: 'select';
      optionId: string;
    }
  | {
      action: 'accept';
      content: Record<string, ElicitationAnswerValue>;
    }
  | {
      action: 'decline';
    }
  | {
      action: 'cancel';
    };
