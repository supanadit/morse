import type {
  PrepareSwitchEngineResponse,
  SwitchEngineContextMode,
} from '@morse/protocol';

export interface ProjectPickerOption {
  name: string;
  path: string;
  sessionCount: number;
}

export interface SessionTabItem {
  id: string;
  title: string;
  engineId: string;
  streaming: boolean;
  isDraft?: boolean;
  isFile?: boolean;
  isPrompt?: boolean;
  dirty?: boolean;
  tooltip?: string;
}

export interface SessionFileChipItem {
  id: string;
  title: string;
  /** Shown on a second line only when another open chip shares `title`. */
  dir?: string;
  path: string;
  badge?: string;
}

export interface TabReorderEvent {
  fromIndex: number;
  toIndex: number;
}

export interface SwitchEngineModalState {
  readonly sessionId: string;
  readonly fromEngineId: string;
  readonly targetEngineId: string;
  readonly contextMode: SwitchEngineContextMode;
  readonly instructions: string;
  readonly preparing: boolean;
  readonly switching: boolean;
  readonly prepared: PrepareSwitchEngineResponse | null;
  readonly summaryDraft: string;
  readonly error: string | null;
}
