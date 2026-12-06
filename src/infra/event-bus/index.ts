import type {
  ChangeChannel,
  ChangeChannelStore,
  DomainEvent,
  DomainEventType,
  EventBus,
  EventHandler,
  LegacyToolsChangedNotification,
  MemoryEventBusOptions,
  StoreChangeEventBusOptions,
  Unsubscribe
} from "./types";

const DOMAIN_EVENT_TYPES: ReadonlySet<DomainEventType> = new Set<DomainEventType>([
  "release.activated",
  "binding.changed",
  "credential.revoked",
  "policy.updated",
  "tools.changed",
  "candidate.updated",
  "write.ticket.updated"
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalize either a typed DomainEvent or a legacy `{ type: "mcp-tools-changed", consumerId }`
 * notification into a typed DomainEvent. Returns null for unknown/malformed payloads.
 */
function normalizeDomainEvent(payload: unknown): DomainEvent | null {
  if (!isPlainRecord(payload) || typeof payload.type !== "string") {
    return null;
  }
  if (payload.type === "mcp-tools-changed") {
    const consumerId =
      typeof payload.consumerId === "string" || payload.consumerId === null
        ? payload.consumerId
        : null;
    return { type: "tools.changed", consumerId };
  }
  if (DOMAIN_EVENT_TYPES.has(payload.type as DomainEventType)) {
    return payload as unknown as DomainEvent;
  }
  return null;
}

function assertPublishableEvent(
  event: DomainEvent | LegacyToolsChangedNotification
): DomainEvent {
  const normalized = normalizeDomainEvent(event);
  if (!normalized) {
    throw new TypeError("EventBus publish requires a valid DomainEvent");
  }
  return normalized;
}

async function dispatchToHandlers(
  handlers: Set<EventHandler>,
  event: DomainEvent,
  onError?: (error: unknown, event: DomainEvent) => void
): Promise<void> {
  await Promise.all(
    [...handlers].map(async (handler: EventHandler) => {
      try {
        await handler(event);
      } catch (error) {
        if (typeof onError === "function") {
          onError(error, event);
        }
      }
    })
  );
}

/**
 * In-process EventBus implementation for single-instance deployments and tests.
 */
function createMemoryEventBus(options: MemoryEventBusOptions = {}): EventBus {
  const handlers = new Set<EventHandler>();
  let closed = false;

  return {
    async publish(event: DomainEvent): Promise<void> {
      if (closed) return;
      const normalized = assertPublishableEvent(event);
      await dispatchToHandlers(handlers, normalized, options.onError);
    },

    async subscribe(handler: EventHandler): Promise<Unsubscribe> {
      if (typeof handler !== "function") {
        throw new TypeError("EventBus subscribe requires a handler function");
      }
      if (closed) {
        return () => {};
      }
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    async close(): Promise<void> {
      closed = true;
      handlers.clear();
    }
  };
}

/**
 * EventBus backed by `store.createChangeChannel` (e.g. PostgreSQL LISTEN/NOTIFY).
 * Multiplexes multiple local subscribers over a single channel subscription and
 * translates legacy `{ type: "mcp-tools-changed", consumerId }` payloads into
 * `tools.changed` DomainEvents for backwards compatibility.
 */
function createStoreChangeEventBus(
  store: ChangeChannelStore,
  options: StoreChangeEventBusOptions = {}
): EventBus {
  if (!store || typeof store.createChangeChannel !== "function") {
    throw new TypeError("createStoreChangeEventBus requires a store with createChangeChannel()");
  }

  const channelName = options.channelName || "dataapi_changes";
  const channel: ChangeChannel = store.createChangeChannel({ name: channelName });
  const handlers = new Set<EventHandler>();
  let channelUnsubscribe: (() => void) | null = null;
  let subscribeInFlight: Promise<void> | null = null;
  let closed = false;

  function ensureChannelSubscribed(): Promise<void> {
    if (closed) return Promise.resolve();
    if (channelUnsubscribe) return Promise.resolve();
    if (!subscribeInFlight) {
      subscribeInFlight = channel
        .subscribe((payload: unknown) => {
          if (closed) return;
          const event = normalizeDomainEvent(payload);
          if (!event) return;
          void dispatchToHandlers(handlers, event, options.onError);
        })
        .then((unsubscribe: () => void) => {
          if (closed) {
            if (typeof unsubscribe === "function") unsubscribe();
            return;
          }
          channelUnsubscribe = typeof unsubscribe === "function" ? unsubscribe : () => {};
        })
        .catch((error: unknown) => {
          subscribeInFlight = null;
          throw error;
        });
    }
    return subscribeInFlight;
  }

  return {
    async publish(event: DomainEvent): Promise<void> {
      if (closed) return;
      const normalized = assertPublishableEvent(event);
      await channel.publish(normalized);
    },

    async subscribe(handler: EventHandler): Promise<Unsubscribe> {
      if (typeof handler !== "function") {
        throw new TypeError("EventBus subscribe requires a handler function");
      }
      if (closed) {
        return () => {};
      }
      handlers.add(handler);
      try {
        await ensureChannelSubscribed();
      } catch (error) {
        handlers.delete(handler);
        throw error;
      }
      return () => {
        handlers.delete(handler);
      };
    },

    async close(): Promise<void> {
      closed = true;
      handlers.clear();
      if (channelUnsubscribe) {
        try {
          channelUnsubscribe();
        } catch {
          // Ignore unsubscribe cleanup failures.
        }
        channelUnsubscribe = null;
      }
      await channel.close();
    }
  };
}

module.exports = {
  DOMAIN_EVENT_TYPES,
  normalizeDomainEvent,
  createMemoryEventBus,
  createStoreChangeEventBus
};
