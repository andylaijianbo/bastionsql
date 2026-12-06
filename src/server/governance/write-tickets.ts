"use strict";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface Actor {
  id?: string;
  actorId?: string;
  roles?: string[];
  team?: string | null;
}

interface WriteTicketStorePort {
  meta?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
    list(prefix?: string | null): Promise<Array<{ key: string; value: unknown }>>;
  };
  apis?: {
    get(id: string): Promise<Record<string, unknown> | null | undefined>;
  };
  auditEvents?: {
    create(record: Record<string, unknown>): Promise<unknown>;
  };
  transaction?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface WriteTicketRecord {
  ticketId: string;
  apiId: string;
  environment: string;
  maxEstimatedRows: number;
  reason: string;
  requestedBy: string | null;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  singleUse: boolean;
  consumedAt: string | null;
  consumedByIdemHash: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { ROLES } = require("../../kernel/roles") as { ROLES: Record<string, string> };
const {
  withTransaction,
  recordAudit,
  auditActor,
  isApiVisibleToActor,
  checkRole,
  authorizeApiAction
} = require("../support") as {
  withTransaction: <T>(store: WriteTicketStorePort, fn: () => Promise<T>) => Promise<T>;
  recordAudit: (
    store: WriteTicketStorePort,
    actor: Actor | null | undefined,
    action: string,
    targetType: string,
    targetId: string,
    summary: string,
    details?: Record<string, unknown>
  ) => Promise<void>;
  auditActor: (actor: Actor | null | undefined, fallback?: Actor | null) => Actor;
  isApiVisibleToActor: (api: Record<string, unknown> | null | undefined, actor: Actor | null | undefined) => boolean;
  checkRole: (actor: Actor | null | undefined, allowedRoles: string[], operationName?: string) => void;
  authorizeApiAction: (actor: Actor | null | undefined, api: Record<string, unknown> | null | undefined, action?: string) => void;
};

const TICKET_META_PREFIX = "write.ticket.";
const ALLOWED_ENVIRONMENTS = new Set(["dev", "test", "prod"]);

function hashIdempotencyKey(idempotencyKey: string): string {
  return crypto.createHash("sha256").update(String(idempotencyKey || "").trim()).digest("hex");
}

function ticketMetaKey(ticketId: string): string {
  return `${TICKET_META_PREFIX}${ticketId}`;
}

function createWriteTicketService(store: WriteTicketStorePort) {
  const ISSUE_ROLES = [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN];
  const LIST_ROLES = [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN];

  function assertMetaAvailable(): NonNullable<WriteTicketStorePort["meta"]> {
    if (!store || !store.meta || typeof store.meta.get !== "function") {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Write approval ticket store is unavailable");
    }
    return store.meta;
  }

  return {
    async issue({
      apiId,
      environment = "prod",
      maxEstimatedRows,
      reason,
      expiresInSeconds = 3600,
      singleUse = true,
      requestedBy = null,
      actor
    }: {
      apiId: string;
      environment?: string;
      maxEstimatedRows: number;
      reason: string;
      expiresInSeconds?: number;
      singleUse?: boolean;
      requestedBy?: string | null;
      actor: Actor;
    }): Promise<WriteTicketRecord> {
      const meta = assertMetaAvailable();
      checkRole(actor, ISSUE_ROLES, "issue write approval ticket");
      const actorId = actor?.id || actor?.actorId || "";
      if (!apiId || typeof apiId !== "string") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
      }
      if (!ALLOWED_ENVIRONMENTS.has(environment)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Invalid environment '${String(environment)}'`);
      }
      const trimmedReason = typeof reason === "string" ? reason.trim() : "";
      if (trimmedReason.length < 8 || trimmedReason.length > 500) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "Approval ticket reason must be between 8 and 500 characters"
        );
      }
      if (typeof maxEstimatedRows !== "number" || !Number.isInteger(maxEstimatedRows) || maxEstimatedRows < 1) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "maxEstimatedRows must be a positive integer");
      }
      if (
        typeof expiresInSeconds !== "number" ||
        !Number.isInteger(expiresInSeconds) ||
        expiresInSeconds < 60 ||
        expiresInSeconds > 86400
      ) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "expiresInSeconds must be an integer between 60 and 86400"
        );
      }

      const normalizedRequestedBy = typeof requestedBy === "string" && requestedBy.trim() ? requestedBy.trim() : null;
      if (normalizedRequestedBy && normalizedRequestedBy === actorId) {
        throw new KernelError(
          CODES.SQLAPI_SELF_APPROVAL,
          "Ticket requester cannot self-approve a formal write approval ticket",
          { retry: false }
        );
      }

      return withTransaction(store, async () => {
        const api = store.apis ? await store.apis.get(apiId) : null;
        if (!api) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `SQL API '${apiId}' not found`);
        }
        authorizeApiAction(actor, api, "issue write ticket for");

        const nowMs = Date.now();
        const ticket: WriteTicketRecord = {
          ticketId: `wtk_${crypto.randomBytes(12).toString("hex")}`,
          apiId,
          environment,
          maxEstimatedRows,
          reason: trimmedReason,
          requestedBy: normalizedRequestedBy,
          issuedBy: actorId,
          issuedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + expiresInSeconds * 1000).toISOString(),
          singleUse: singleUse !== false,
          consumedAt: null,
          consumedByIdemHash: null,
          revokedAt: null,
          revokedBy: null,
          revokeReason: null
        };

        await meta.set(ticketMetaKey(ticket.ticketId), ticket);
        await recordAudit(
          store,
          auditActor(actor),
          "write.ticket.issue",
          "write-ticket",
          ticket.ticketId,
          `Issued write approval ticket ${ticket.ticketId} for ${apiId} (${environment}, maxEstimatedRows=${maxEstimatedRows})`,
          {
            ticketId: ticket.ticketId,
            apiId,
            environment,
            maxEstimatedRows,
            expiresAt: ticket.expiresAt,
            singleUse: ticket.singleUse,
            reason: trimmedReason
          }
        );
        return ticket;
      });
    },

    async list({ apiId, actor }: { apiId: string; actor: Actor }): Promise<WriteTicketRecord[]> {
      const meta = assertMetaAvailable();
      checkRole(actor, LIST_ROLES, "list write approval tickets");
      const api = store.apis ? await store.apis.get(apiId) : null;
      if (!api) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `SQL API '${apiId}' not found`);
      }
      if (!isApiVisibleToActor(api, actor)) {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor?.id}' is not authorized to view write tickets for '${apiId}'`);
      }
      const entries = await meta.list(TICKET_META_PREFIX);
      return entries
        .map((e) => e.value as WriteTicketRecord)
        .filter((t) => t && t.apiId === apiId)
        .sort((a, b) => String(b.issuedAt || "").localeCompare(String(a.issuedAt || "")));
    },

    async revoke({
      ticketId,
      reason = "",
      actor
    }: {
      ticketId: string;
      reason?: string;
      actor: Actor;
    }): Promise<WriteTicketRecord> {
      const meta = assertMetaAvailable();
      checkRole(actor, ISSUE_ROLES, "revoke write approval ticket");
      const cleanId = typeof ticketId === "string" ? ticketId.trim() : "";
      if (!cleanId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "ticketId is required");
      }

      return withTransaction(store, async () => {
        const existing = (await meta.get(ticketMetaKey(cleanId))) as WriteTicketRecord | null;
        if (!existing) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Write approval ticket '${cleanId}' not found`);
        }
        const api = store.apis ? await store.apis.get(existing.apiId) : null;
        if (api) {
          authorizeApiAction(actor, api, "revoke write ticket for");
        }
        if (existing.revokedAt) {
          return existing;
        }
        const actorId = actor?.id || actor?.actorId || "";
        const updated: WriteTicketRecord = {
          ...existing,
          revokedAt: new Date().toISOString(),
          revokedBy: actorId,
          revokeReason: typeof reason === "string" && reason.trim() ? reason.trim() : "revoked"
        };
        await meta.set(ticketMetaKey(cleanId), updated);
        await recordAudit(
          store,
          auditActor(actor),
          "write.ticket.revoke",
          "write-ticket",
          cleanId,
          `Revoked write approval ticket ${cleanId}`,
          {
            ticketId: cleanId,
            apiId: existing.apiId,
            environment: existing.environment,
            reason: updated.revokeReason
          }
        );
        return updated;
      });
    },

    async verifyAndConsume({
      ticketId,
      apiId,
      environment,
      estimatedRows,
      idempotencyKey
    }: {
      ticketId: string;
      apiId: string;
      environment: string;
      estimatedRows: number;
      idempotencyKey: string;
    }): Promise<void> {
      const meta = assertMetaAvailable();
      const cleanId = typeof ticketId === "string" ? ticketId.trim() : "";
      if (!cleanId) {
        throw new KernelError(CODES.SQLAPI_APPROVAL_REQUIRED, "A valid approvalTicketId is required for batch write execution", {
          retry: false
        });
      }

      return withTransaction(store, async () => {
        const ticket = (await meta.get(ticketMetaKey(cleanId))) as WriteTicketRecord | null;
        if (!ticket) {
          throw new KernelError(CODES.SQLAPI_APPROVAL_REQUIRED, `Approval ticket '${cleanId}' was not found or was not issued by the server`, {
            ticketId: cleanId,
            retry: false
          });
        }
        if (ticket.revokedAt) {
          throw new KernelError(CODES.SQLAPI_APPROVAL_REQUIRED, `Approval ticket '${cleanId}' has been revoked`, {
            ticketId: cleanId,
            retry: false
          });
        }
        const expMs = Date.parse(ticket.expiresAt);
        if (!Number.isFinite(expMs) || Date.now() > expMs) {
          throw new KernelError(CODES.SQLAPI_APPROVAL_REQUIRED, `Approval ticket '${cleanId}' has expired`, {
            ticketId: cleanId,
            retry: false
          });
        }
        if (ticket.apiId !== apiId || ticket.environment !== environment) {
          throw new KernelError(
            CODES.SQLAPI_APPROVAL_REQUIRED,
            `Approval ticket '${cleanId}' is scoped to API '${ticket.apiId}' (${ticket.environment}), not '${apiId}' (${environment})`,
            { ticketId: cleanId, retry: false }
          );
        }
        if (estimatedRows > ticket.maxEstimatedRows) {
          throw new KernelError(
            CODES.SQLAPI_APPROVAL_REQUIRED,
            `Write estimated ${estimatedRows} rows exceeds approval ticket '${cleanId}' cap (${ticket.maxEstimatedRows})`,
            { ticketId: cleanId, estimatedRows, maxEstimatedRows: ticket.maxEstimatedRows, retry: false }
          );
        }

        const idemHash = hashIdempotencyKey(idempotencyKey);
        if (ticket.singleUse && ticket.consumedAt) {
          if (ticket.consumedByIdemHash === idemHash) {
            // Same Idempotency-Key replay is permitted even on single-use tickets.
            return;
          }
          throw new KernelError(
            CODES.SQLAPI_APPROVAL_REQUIRED,
            `Single-use approval ticket '${cleanId}' has already been consumed by another write request`,
            { ticketId: cleanId, retry: false }
          );
        }

        if (!ticket.consumedAt) {
          const updated: WriteTicketRecord = {
            ...ticket,
            consumedAt: new Date().toISOString(),
            consumedByIdemHash: idemHash
          };
          await meta.set(ticketMetaKey(cleanId), updated);
        }
      });
    }
  };
}

module.exports = { createWriteTicketService };
