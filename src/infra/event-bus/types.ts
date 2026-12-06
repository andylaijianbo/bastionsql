export interface ReleaseActivatedEvent {
  type: "release.activated";
  apiId: string;
  releaseNo?: number;
  environment?: string;
  actorId?: string | null;
  timestamp?: string;
}

export interface BindingChangedEvent {
  type: "binding.changed";
  consumerId: string;
  apiId?: string;
  bindingId?: string;
  environment?: string;
  action?: "created" | "updated" | "revoked";
  timestamp?: string;
}

export interface CredentialRevokedEvent {
  type: "credential.revoked";
  credentialId: string;
  consumerId?: string | null;
  timestamp?: string;
}

export interface PolicyUpdatedEvent {
  type: "policy.updated";
  version?: string;
  hash?: string;
  source?: string;
  timestamp?: string;
}

export interface ToolsChangedEvent {
  type: "tools.changed";
  consumerId?: string | null;
  timestamp?: string;
}

export interface CandidateUpdatedEvent {
  type: "candidate.updated";
  apiId: string;
  candidateId?: string;
  state?: string;
  environment?: string;
  action?: string;
  timestamp?: string;
}

export interface WriteTicketUpdatedEvent {
  type: "write.ticket.updated";
  apiId: string;
  ticketId?: string;
  environment?: string;
  action?: "issued" | "revoked";
  timestamp?: string;
}

export type DomainEvent =
  | ReleaseActivatedEvent
  | BindingChangedEvent
  | CredentialRevokedEvent
  | PolicyUpdatedEvent
  | ToolsChangedEvent
  | CandidateUpdatedEvent
  | WriteTicketUpdatedEvent;

export type DomainEventType = DomainEvent["type"];

export interface LegacyToolsChangedNotification {
  type: "mcp-tools-changed";
  consumerId?: string | null;
}

export type EventHandler = (event: DomainEvent) => void | Promise<void>;

export type Unsubscribe = () => void | Promise<void>;

export interface EventBus {
  publish(event: DomainEvent): Promise<void>;
  subscribe(handler: EventHandler): Promise<Unsubscribe>;
  close(): Promise<void>;
}

export interface ChangeChannel {
  name?: string;
  publish(payload: unknown): Promise<void>;
  subscribe(handler: (payload: unknown) => void): Promise<() => void>;
  close(): Promise<void>;
}

export interface ChangeChannelStore {
  createChangeChannel?: (options?: { name?: string }) => ChangeChannel;
}

export interface MemoryEventBusOptions {
  onError?: (error: unknown, event: DomainEvent) => void;
}

export interface StoreChangeEventBusOptions {
  channelName?: string;
  onError?: (error: unknown, event?: DomainEvent) => void;
}
