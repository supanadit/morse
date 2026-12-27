import type { ResolveInteractionRequest } from '@morse/protocol';

export interface InteractionSubmitEvent {
  interactionId: string;
  resolution: ResolveInteractionRequest;
}

export interface TurnMinimapItem {
  id: string;
  text: string;
}
