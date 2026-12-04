"use strict";

// Notification outbox (review-06 §3): disabled by default, idempotent enqueue,
// real delivery to a local receiver, bounded retries that end in a dead letter,
// and an SSRF allow-list for the destination.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createWebhookChannel, createEmailChannel } = require("../../src/server/operations/notification-dispatch");

async function startReceiver() {
  const received = [];
  let failNext = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (failNext) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      received.push(JSON.parse(body || "{}"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/notify`,
    received,
    failNext(value) {
      failNext = value;
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function notification(idempotencyKey, maxAttempts) {
  return {
    id: "ntf_" + idempotencyKey,
    idempotencyKey,
    kind: "test",
    channel: "ops",
    payload: { hello: "world" },
    maxAttempts,
    nextAttemptAtMs: Date.now(),
    createdAtMs: Date.now()
  };
}

test("outbox: disabled by default, idempotent, real delivery, dead letter, SSRF allow-list", async () => {
  const receiver = await startReceiver();
  const enabled = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: {
      store: { type: "memory" },
      notifications: {
        enabled: true,
        reminderChannel: "ops",
        channels: { ops: { type: "webhook", url: receiver.url } },
        maxAttempts: 2,
        dispatchIntervalMs: 60000,
        batchLimit: 10
      }
    }
  });
  const running = await enabled.listen(0, "127.0.0.1");
  try {
    const schedule = enabled.jobSchedule().find((entry) => entry.name === "notification-dispatch");
    assert.equal(schedule.configured, true);

    const first = await enabled.store.notifications.enqueue(notification("key-1", 2));
    assert.equal(first.created, true);
    const duplicate = await enabled.store.notifications.enqueue(notification("key-1", 2));
    assert.equal(duplicate.created, false, "the idempotency key makes a re-enqueue a no-op");

    const run = await enabled.runScheduledJob("notification-dispatch");
    assert.equal(run.delivered, 1);
    assert.equal(receiver.received.length, 1);
    assert.equal(receiver.received[0].kind, "test");
    assert.deepEqual(receiver.received[0].payload, { hello: "world" });

    // A second run must not re-deliver: the row is delivered.
    await enabled.runScheduledJob("notification-dispatch");
    assert.equal(receiver.received.length, 1, "a delivered notification is not sent twice");

    // A failing receiver exhausts the attempts and ends in the dead-letter list.
    receiver.failNext(true);
    await enabled.store.notifications.enqueue(notification("key-2", 1));
    const failedRun = await enabled.runScheduledJob("notification-dispatch");
    assert.equal(failedRun.dead, 1);
    const stats = await enabled.store.notifications.stats();
    assert.equal(stats.byStatus.delivered, 1);
    assert.equal(stats.byStatus.dead, 1);

    // The read surface exposes the dead letters to an administrator/auditor.
    await enabled.identity.createAccount({ id: "ntf-admin", name: "Admin", roles: [ROLES.AUDITOR] });
    const auditor = await enabled.identity.issueAuthorToken({ accountId: "ntf-admin" });
    const listed = await fetch(`${running.url}/manage/notifications`, { headers: { Authorization: `Bearer ${auditor.rawToken}` } });
    assert.equal(listed.status, 200);
    const payload = await listed.json();
    assert.equal(payload.deadLetters.length, 1);
    assert.equal(payload.deadLetters[0].lastError, "HTTP_500");

    // Default configuration keeps the outbox off: nothing is produced or sent.
    const disabled = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    await disabled.listen(0, "127.0.0.1");
    try {
      const disabledSchedule = disabled.jobSchedule().find((entry) => entry.name === "notification-dispatch");
      assert.equal(disabledSchedule.configured, false);
      assert.equal((await disabled.store.notifications.stats()).total, 0);
    } finally {
      await disabled.close();
    }

    // A destination outside the allow-list is refused at construction.
    assert.throws(
      () => createWebhookChannel({ url: "http://evil.example/notify", allowedHosts: ["studio.internal.example"] }),
      /loopback|allow-list/
    );
    assert.throws(
      () => createWebhookChannel({ url: "https://evil.example/notify", allowedHosts: ["studio.internal.example"] }),
      /allow-list/
    );
    // R207-06: email is now a real channel. It is never constructed as an HTTP
    // channel, and it refuses to exist without an SMTP transport rather than
    // pretending to deliver.
    assert.throws(() => createWebhookChannel({ type: "email", url: "https://mail.internal.example/smtp" }), /not an HTTP channel/);
    assert.throws(
      () => createEmailChannel({ from: "ops@example.com", to: ["ops@example.com"] }),
      /SMTP transport/
    );
    // A non-loopback webhook with no allow-list is refused (SSRF hardening).
    assert.throws(() => createWebhookChannel({ url: "https://anywhere.example/notify" }), /allowedHosts/);
    // Embedded credentials in the URL are refused.
    assert.throws(
      () => createWebhookChannel({ url: "https://user:pass@studio.internal.example/notify", allowedHosts: ["studio.internal.example"] }),
      /credentials/
    );

    // The Feishu and WeCom bot channels are implemented and post the provider's
    // documented payload shape to the configured endpoint.
    receiver.failNext(false);
    const feishu = createWebhookChannel({ type: "feishu-bot", url: receiver.url });
    const wecom = createWebhookChannel({ type: "wecom-bot", url: receiver.url });
    const sample = { kind: "approval-sla", payload: { candidateId: "c-1" } };
    assert.equal((await feishu.send(sample)).ok, true);
    assert.equal((await wecom.send(sample)).ok, true);
    const feishuBody = receiver.received[receiver.received.length - 2];
    const wecomBody = receiver.received[receiver.received.length - 1];
    assert.equal(feishuBody.msg_type, "text");
    assert.match(feishuBody.content.text, /approval-sla/);
    assert.equal(wecomBody.msgtype, "text");
    assert.match(wecomBody.text.content, /approval-sla/);
  } finally {
    await enabled.close();
    await receiver.close();
  }
});
