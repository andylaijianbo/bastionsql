"use strict";

// Notification outbox dispatcher (review-06 §3).
//
// One dispatcher at a time (the job coordinator holds the lock). Delivery is
// bounded: a per-attempt timeout, a destination allow-list, and exponential
// back-off with a maximum number of attempts that ends in an explicit
// dead-letter state. Nothing is marked delivered unless the receiver answered.

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");

const DEFAULT_TIMEOUT_MS = 5000;
const BACKOFF_BASE_MS = 30000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

// Channel types this deployment implements. The bot/webhook channels post to a
// configured endpoint with the provider's documented payload; the email channel
// sends through an injected SMTP transport and never pretends to deliver.
const SUPPORTED_CHANNEL_TYPES = Object.freeze(["webhook", "feishu-bot", "wecom-bot", "email"]);
const SUPPORTED_HTTP_CHANNEL_TYPES = Object.freeze(["webhook", "feishu-bot", "wecom-bot"]);

function notificationText(notification) {
  const payload = notification.payload === null || notification.payload === undefined ? {} : notification.payload;
  return `${notification.kind}: ${JSON.stringify(payload)}`;
}

function bodyForChannel(type, notification) {
  const text = notificationText(notification);
  if (type === "feishu-bot") {
    return { msg_type: "text", content: { text } };
  }
  if (type === "wecom-bot") {
    return { msgtype: "text", text: { content: text } };
  }
  return { kind: notification.kind, payload: notification.payload };
}

function notificationId() {
  return "ntf_" + crypto.randomBytes(8).toString("hex");
}

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

/**
 * A webhook channel posts the notification body to a configured http(s) URL.
 * The host must be in the deployment allow-list, exactly like a data source, so
 * a misconfigured outbox cannot be used as an SSRF probe.
 */
function createWebhookChannel({ type = "webhook", url, allowedHosts = [], timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl }) {
  if (!SUPPORTED_HTTP_CHANNEL_TYPES.includes(type)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `notification channel type '${type}' is not an HTTP channel; supported: ${SUPPORTED_HTTP_CHANNEL_TYPES.join(", ")}`
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "notification webhook url is not a valid absolute URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "notification webhook url must be http(s)");
  }
  // Embedded credentials in the URL would be sent to the receiver and leak into
  // logs; they are refused outright.
  if (parsed.username !== "" || parsed.password !== "") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "notification webhook url must not embed credentials");
  }
  const isLoopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "a plain-http notification webhook is only allowed for loopback");
  }
  // The allow-list is mandatory for anything that is not loopback. An empty
  // list is NOT "allow everything": a misconfigured outbox must not be usable
  // as a general SSRF probe.
  if (!isLoopback) {
    if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "a non-loopback notification webhook requires an explicit 'allowedHosts' allow-list"
      );
    }
    const hostAllowed = allowedHosts.some(
      (entry) => entry === parsed.hostname || (typeof entry === "string" && entry.startsWith("*.") && parsed.hostname.endsWith(entry.slice(1)))
    );
    if (!hostAllowed) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "notification webhook host is not in the configured allow-list"
      );
    }
  }
  const doFetch = fetchImpl || fetch;
  return {
    type,
    async send(notification) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(bodyForChannel(type, notification)),
          signal: controller.signal,
          // A redirect would move the request to a host the allow-list never
          // approved. The initial URL check alone is not proof of the final
          // destination, so redirects are never followed.
          redirect: "manual"
        });
        if (response.status >= 300 && response.status < 400) {
          return { ok: false, errorCode: "REDIRECT_REFUSED" };
        }
        if (!response.ok) return { ok: false, errorCode: "HTTP_" + response.status };
        // A 2xx only means the transport worked: a messenger bot reports a
        // genuine delivery problem inside a 200 body. Read the documented
        // business code and treat a non-zero value as a failure.
        const business = await readBusinessOutcome(type, response);
        if (business) return business;
        return { ok: true };
      } catch (error) {
        return { ok: false, errorCode: error && error.name === "AbortError" ? "TIMEOUT" : "NETWORK" };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

/**
 * Inspect the provider's business-level response. Feishu and WeCom both wrap a
 * real delivery error in an HTTP 200 body, so "response.ok" alone would report a
 * failed delivery as a success. A body that is not JSON is left to the
 * transport verdict (the receiver answered successfully).
 */
async function readBusinessOutcome(type, response) {
  if (type !== "feishu-bot" && type !== "wecom-bot") return null;
  let body = null;
  try {
    const text = typeof response.text === "function" ? await response.text() : "";
    body = text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const raw = type === "feishu-bot" ? (body.code !== undefined ? body.code : body.StatusCode) : body.errcode;
  if (raw === undefined || raw === null) return null;
  const code = Number(raw);
  if (!Number.isFinite(code)) return null;
  if (code === 0) return null;
  return { ok: false, errorCode: "BIZ_" + code };
}

/**
 * Email channel (review-06 §3). Delivery goes through an injected SMTP
 * transport; without one the channel refuses to be created, so "email
 * configured but not wired" fails loudly instead of dropping notifications.
 */
function createEmailChannel({ from, to, subjectPrefix = "[DataAPI Studio]", transport }) {
  if (typeof from !== "string" || from.trim() === "") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "email notification channel requires a non-empty 'from' address");
  }
  if (!Array.isArray(to) || to.length === 0 || to.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "email notification channel requires at least one 'to' recipient");
  }
  if (!transport || typeof transport.sendMail !== "function") {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "email notification channel requires an SMTP transport; configure one or disable the channel"
    );
  }
  return {
    type: "email",
    async send(notification) {
      try {
        await transport.sendMail({
          from,
          to: to.join(", "),
          subject: `${subjectPrefix} ${notification.kind}`,
          text: notificationText(notification)
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, errorCode: error && error.code ? "SMTP_" + error.code : "SMTP" };
      }
    }
  };
}

/**
 * Deliver every due notification once. `channels` maps a channel name to a
 * channel implementation; an unknown channel is a dead letter, not a silent
 * drop.
 */
/**
 * Reminder producer: approval SLA and consumer-credential expiry. Every enqueue
 * carries a deterministic idempotency key, so re-running the scan (or running it
 * on another instance) never duplicates a reminder.
 */
async function enqueueReminders({ store, config = {}, nowMs = Date.now() } = {}) {
  const channel = config.channel || "ops";
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 5;
  const summary = { approvalSla: 0, credentialExpiry: 0, credentialUnused: 0, skipped: 0 };
  const slaMs = (config.approvalSlaHours || 24) * 60 * 60 * 1000;
  const warnMs = (config.credentialExpiryWarnDays || 14) * 24 * 60 * 60 * 1000;
  const unusedMs =
    Number.isInteger(config.credentialUnusedWarnDays) && config.credentialUnusedWarnDays > 0
      ? config.credentialUnusedWarnDays * 24 * 60 * 60 * 1000
      : 0;

  const candidates = await store.candidates.list({});
  for (const candidate of candidates) {
    if (candidate.state !== "AwaitingApproval") continue;
    const proposedAtMs = Date.parse(candidate.createdAt || candidate.at || 0);
    if (!Number.isFinite(proposedAtMs) || nowMs - proposedAtMs < slaMs) continue;
    const result = await store.notifications.enqueue({
      id: notificationId(),
      idempotencyKey: `approval-sla:${candidate.id}:${candidate.definitionHash}`,
      kind: "approval-sla",
      channel,
      payload: { candidateId: candidate.id, apiId: candidate.apiId, environment: candidate.environment || "prod" },
      maxAttempts,
      nextAttemptAtMs: nowMs,
      createdAtMs: nowMs
    });
    if (result.created) summary.approvalSla += 1;
    else summary.skipped += 1;
  }

  const consumers = await store.consumers.list();
  for (const consumer of consumers) {
    const credentials = await store.credentials.listForConsumer(consumer.id);
    for (const credential of credentials) {
      if (credential.revokedAt || !credential.expiresAt) continue;
      const expiresAtMs = Date.parse(credential.expiresAt);
      if (!Number.isFinite(expiresAtMs)) continue;
      const remaining = expiresAtMs - nowMs;
      if (remaining <= warnMs) {
        const result = await store.notifications.enqueue({
          id: notificationId(),
          idempotencyKey: `credential-expiry:${credential.id}:${credential.expiresAt}`,
          kind: remaining <= 0 ? "credential-expired" : "credential-expiring",
          channel,
          payload: { consumerId: consumer.id, credentialId: credential.id, expiresAt: credential.expiresAt },
          maxAttempts,
          nextAttemptAtMs: nowMs,
          createdAtMs: nowMs
        });
        if (result.created) summary.credentialExpiry += 1;
        else summary.skipped += 1;
      }
      // Long-unused credential reminder (review-06 §3): a credential that has
      // never been used or whose last use predates the window is reported, with
      // a deterministic key so repeated scans do not duplicate the reminder.
      if (unusedMs > 0) {
        const lastUsedMs = credential.lastUsedAt ? Date.parse(credential.lastUsedAt) : NaN;
        const referenceMs = Number.isFinite(lastUsedMs) ? lastUsedMs : Date.parse(credential.createdAt || 0);
        if (Number.isFinite(referenceMs) && nowMs - referenceMs >= unusedMs) {
          const result = await store.notifications.enqueue({
            id: notificationId(),
            idempotencyKey: `credential-unused:${credential.id}:${credential.lastUsedAt || "never"}`,
            kind: "credential-unused",
            channel,
            payload: {
              consumerId: consumer.id,
              credentialId: credential.id,
              lastUsedAt: credential.lastUsedAt || null
            },
            maxAttempts,
            nextAttemptAtMs: nowMs,
            createdAtMs: nowMs
          });
          if (result.created) summary.credentialUnused += 1;
          else summary.skipped += 1;
        }
      }
    }
  }
  return summary;
}

async function dispatchDueNotifications({ store, channels = {}, nowMs = Date.now(), limit = 50 }) {
  const due = await store.notifications.due({ nowMs, limit });
  const summary = { due: due.length, delivered: 0, retried: 0, dead: 0 };
  for (const notification of due) {
    const channel = channels[notification.channel];
    const attempts = notification.attempts + 1;
    if (!channel) {
      await store.notifications.markFailed({
        id: notification.id,
        atMs: nowMs,
        errorCode: "CHANNEL_UNAVAILABLE",
        nextAttemptAtMs: nowMs,
        attempts: notification.maxAttempts,
        maxAttempts: notification.maxAttempts
      });
      summary.dead += 1;
      continue;
    }
    const result = await channel.send(notification);
    if (result.ok) {
      await store.notifications.markDelivered({ id: notification.id, atMs: nowMs });
      summary.delivered += 1;
      continue;
    }
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    const updated = await store.notifications.markFailed({
      id: notification.id,
      atMs: nowMs,
      errorCode: result.errorCode,
      nextAttemptAtMs: nowMs + backoff,
      attempts,
      maxAttempts: notification.maxAttempts
    });
    if (updated && updated.status === "dead") summary.dead += 1;
    else summary.retried += 1;
  }
  return summary;
}

module.exports = {
  BACKOFF_BASE_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_BACKOFF_MS,
  SUPPORTED_CHANNEL_TYPES,
  SUPPORTED_HTTP_CHANNEL_TYPES,
  bodyForChannel,
  createEmailChannel,
  createWebhookChannel,
  dispatchDueNotifications,
  enqueueReminders,
  notificationId
};
