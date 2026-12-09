export interface ClientMessage {
  type: string;
}

export interface HostEvent {
  type: string;
}

export interface HostTransport {
  send(message: ClientMessage): void;
  onEvent(handler: (event: HostEvent) => void): () => void;
}
