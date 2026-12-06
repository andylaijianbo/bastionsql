const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const yaml = require("yaml");
const { createKernel } = require("../kernel");
const { CODES, KernelError } = require("../kernel/errors");
const { startServer } = require("../serve/server");

const VALUE_FLAGS = new Set([
  "workspace",
  "actor",
  "param",
  "field",
  "to",
  "port",
  "host",
  "name",
  "path",
  "method",
  "operation",
  "id",
  "status",
  "query",
  "server",
  "token",
  "comment",
  "state",
  "db",
  "config",
  "admin",
  "token-file",
  "limit",
  "from",
  "from-hash",
  "account",
  "ttl-days",
  "ip-allowlist",
  "role",
  "prefer",
  "api"
]);

function wantsJson(argv) {
  return argv.includes("--json") || argv.some((arg) => arg.startsWith("--json="));
}

function parseArgs(argv) {
  const flags = {
    json: false,
    params: [],
    fields: [],
    apis: []
  };
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    let name = arg.slice(2);
    let value;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }

    if (name === "json") {
      flags.json = true;
      continue;
    }
    if (name === "restore-draft") {
      flags.restoreDraft = true;
      continue;
    }
    if (name === "ephemeral") {
      flags.ephemeral = true;
      continue;
    }
    if (name === "allow-insecure-http") {
      flags.allowInsecureHttp = true;
      continue;
    }
    if (name === "dry-run") {
      flags.dryRun = true;
      continue;
    }
    if (name === "apply") {
      flags.apply = true;
      continue;
    }
    if (name === "include-candidates") {
      flags.includeCandidates = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown option --${name}`);
    }
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        if (name === "server") {
          flags.server = true;
          continue;
        }
        throw new Error(`Option --${name} requires a value`);
      }
      i += 1;
    }
    if (name === "param") flags.params.push(value);
    else if (name === "field") flags.fields.push(value);
    else if (name === "api") {
      for (const item of String(value).split(",")) {
        const trimmed = item.trim();
        if (trimmed) flags.apis.push(trimmed);
      }
    } else if (name === "token-file") {
      flags.tokenFile = value;
      flags["token-file"] = value;
    } else flags[name] = value;
  }

  return { flags, positionals };
}

function parseParams(pairs) {
  const params = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq === -1) params[pair] = "";
    else params[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return params;
}

function requireId(id) {
  if (!id) throw new Error("API id is required");
  return id;
}

function resolveActor(flags) {
  return flags.actor || process.env.DATAAPI_ACTOR || undefined;
}

/**
 * Compute the store section for `server start`/`server bootstrap`.
 *
 * The configured store type is preserved (default: PostgreSQL). Explicit CLI
 * flags win, in this order: `--ephemeral` (in-memory) overrides `--db`
 * (SQLite file). Both are documented compatibility selections for local use;
 * neither is applied implicitly.
 */
function overrideStoreFromFlags(baseStore = {}, flags = {}) {
  if (flags.ephemeral) return { type: "memory" };
  if (flags.db) return { type: "sqlite", path: flags.db };
  return { ...baseStore };
}

/**
 * A stable, redacted description of a shutdown failure. Server close errors are
 * already mapped to fixed messages; for anything else only the error kind is
 * reported so no raw driver text, URL, key or token can reach stderr.
 */
function describeShutdownError(err) {
  if (err instanceof KernelError) return `${err.code}: ${err.message}`;
  const name = err && err.name ? String(err.name) : "Error";
  return `${name}: shutdown was not confirmed`;
}

/**
 * Owns the CLI's SIGINT/SIGTERM listeners for `server start`/`bootstrap`.
 *
 * The listeners are registered immediately after the owned server resources
 * exist and before the first await, so a signal that arrives while
 * initialisation is still running cancels the start instead of leaving a pool
 * or a timer behind. Only this CLI's listeners are ever removed; a caller's
 * own handlers are untouched.
 */
function createStartupShutdownController(serverInstance) {
  let signal = null;
  let started = false;
  let closeFailure = null;
  let closePromise = null;
  let disposed = false;

  const closeOnce = () => {
    if (!closePromise) {
      closePromise = (async () => {
        try {
          await serverInstance.close();
        } catch (err) {
          closeFailure = err;
        }
      })();
    }
    return closePromise;
  };

  const onSignal = (name) => {
    if (signal) return;
    signal = name;
    closeOnce().then(() => {
      if (closeFailure) {
        // A shutdown that could not be confirmed is reported even while the
        // process is still initialising; the exit code is set either way.
        writeStderr(`[Server] Shutdown on ${name} was not confirmed: ${describeShutdownError(closeFailure)}`);
        process.exitCode = 1;
      } else if (started) {
        writeStderr(`[Server] Shut down cleanly on ${name}.`);
      }
      // The CLI removes both of its own listeners once the shutdown settles,
      // for a successful and a failed close alike. Handler registered by other
      // callers are never touched, and `cancelledBy` stays readable so a flow
      // that is still pending keeps seeing the cancellation.
      dispose();
    }).catch(() => {});
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");

  function dispose() {
    if (disposed) return;
    disposed = true;
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  return {
    get cancelledBy() {
      return signal;
    },
    markStarted() {
      started = true;
    },
    /** Await the (shared) close and report whether it could not be confirmed. */
    async shutdown() {
      await closeOnce();
      return closeFailure;
    },
    /** Remove only this controller's listeners (idempotent). */
    dispose
  };
}

function startupCancelledError(signal) {
  return new Error(`Startup cancelled by ${signal} before the server started`);
}

// ---------------------------------------------------------------------------
// Identity CLI (review-05 §2). The device-code flow is the one path that works
// in an internal network without a public callback: the CLI prints a short
// human code, a signed-in human approves it, and the CLI claims a real session
// token. The token is stored in a 0600 file, never on the command line.
// ---------------------------------------------------------------------------

function defaultTokenFile() {
  return path.join(os.homedir(), ".dataapi", "token");
}

function resolveTokenFile(flags) {
  return flags.tokenFile || process.env.DATAAPI_TOKEN_FILE || defaultTokenFile();
}

function readStoredToken(flags) {
  try {
    const file = resolveTokenFile(flags);
    if (!fs.existsSync(file)) return null;
    const value = fs.readFileSync(file, "utf8").trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

function writeStoredToken(flags, token) {
  const file = resolveTokenFile(flags);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token, { mode: 0o600 });
  return file;
}

function resolveServer(workspace, flags) {
  let server = typeof flags.server === "string" ? flags.server : undefined;
  if (!server) {
    const studioFile = path.join(workspace, "studio.yaml");
    if (fs.existsSync(studioFile)) {
      try {
        const parsed = yaml.parse(fs.readFileSync(studioFile, "utf8"));
        if (parsed && parsed.server) server = parsed.server;
      } catch (_) {}
    }
    if (!server) server = process.env.DATAAPI_SERVER;
  }
  if (!server) {
    throw new KernelError(
      CODES.SQLAPI_CONFIG_INVALID || "SQLAPI_CONFIG_INVALID",
      "Server address required (use --server, DATAAPI_SERVER, or studio.yaml server:)"
    );
  }
  return server.replace(/\/+$/, "");
}

async function authRequest(server, method, requestPath, token, body) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${server}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text };
}

async function runAuthCommand(positionals, flags, workspace, json) {
  const command = positionals[0];
  const server = resolveServer(workspace, flags);
  if (command === "whoami") {
    const token = flags.token || process.env.DATAAPI_TOKEN || readStoredToken(flags);
    if (!token) throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Not logged in (run `dataapi login`)");
    const res = await authRequest(server, "GET", "/manage/auth/session", token);
    if (res.status !== 200) {
      throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, `whoami failed with status ${res.status}`);
    }
    writeStdout(json ? JSON.stringify(res.body) : `${res.body.id}\t${(res.body.roles || []).join(",")}\t${res.body.team}`);
    return;
  }
  if (command === "logout") {
    const token = flags.token || process.env.DATAAPI_TOKEN || readStoredToken(flags);
    if (token) await authRequest(server, "POST", "/auth/logout", token, {}).catch(() => {});
    const file = resolveTokenFile(flags);
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    writeStdout(json ? JSON.stringify({ loggedOut: true }) : "Logged out.");
    return;
  }
  if (command !== "login") throw new Error(`Unknown command: ${positionals.join(" ")}`);

  const clientBinding = `cli-${os.hostname()}-${process.pid}`;
  const started = await authRequest(server, "POST", "/auth/device/start", null, { clientBinding });
  if (started.status !== 200) {
    throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `Device login could not start (status ${started.status})`);
  }
  if (!json) {
    writeStderr(`Open the Studio workbench and approve code: ${started.body.userCode}`);
    writeStderr(`Workbench link: ${server}/?device=${encodeURIComponent(started.body.userCode)}`);
    writeStderr(`This code expires at ${started.body.expiresAt}.`);
  }
  const interval = Math.max(250, Number(started.body.intervalMs) || 1000);
  const maxPolls = Math.max(1, Number(started.body.maxPolls) || 60);
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, interval));
    const poll = await authRequest(server, "POST", "/auth/device/token", null, {
      requestSecret: started.body.requestSecret,
      clientBinding
    });
    if (poll.status === 200 && poll.body && poll.body.status === "approved") {
      const file = writeStoredToken(flags, poll.body.token);
      writeStdout(
        json
          ? JSON.stringify({ id: poll.body.accountId, roles: poll.body.roles, team: poll.body.team, tokenFile: file })
          : `Logged in as ${poll.body.accountId} (roles: ${(poll.body.roles || []).join(",")}). Token stored at ${file}.`
      );
      return;
    }
    if (poll.status === 429) continue;
    if (poll.status === 200 && poll.body && poll.body.status === "pending") continue;
    // Any other status is terminal (expired, already claimed, ...).
    throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, `Device login failed with status ${poll.status}`);
  }
  throw new KernelError(CODES.SQLAPI_TIMEOUT, "Device login timed out before it was approved");
}

// ---------------------------------------------------------------------------
// Audit chain CLI (review-07 §2, ADR-0033). The chain lives in the server's
// store, so these commands talk to the management API; the operator keeps the
// signed checkpoint file outside the database.
// ---------------------------------------------------------------------------

function requireManageToken(flags) {
  const token = flags.token || process.env.DATAAPI_TOKEN || readStoredToken(flags);
  if (!token) throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Not logged in (run `dataapi login`)");
  return token;
}

function encodeBase64Json(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

async function runAuditCommand(positionals, flags, workspace, json) {
  const action = positionals[1];
  if (!["verify", "export", "checkpoint"].includes(action)) {
    throw new Error(action ? `Unknown command: audit ${action}` : "Unknown command: audit");
  }
  const server = resolveServer(workspace, flags);
  const token = requireManageToken(flags);

  const query = new URLSearchParams();
  if (flags.limit !== undefined) query.set("limit", String(flags.limit));
  // The token file is never a checkpoint file; only an explicit --path names
  // the externally stored checkpoint.
  const checkpointFile = flags.path || null;

  if (action === "verify") {
    // A signed checkpoint is the only external evidence that can prove the
    // whole chain and a tail deletion.
    if (checkpointFile && fs.existsSync(checkpointFile)) {
      const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
      query.set("checkpoint", encodeBase64Json(checkpoint));
      if (flags.from !== undefined) {
        query.set("start", encodeBase64Json({ sequence: Number(flags.from), prevHash: flags["from-hash"] || checkpoint.hash }));
      }
    } else if (flags.from !== undefined) {
      query.set("start", encodeBase64Json({ sequence: Number(flags.from), prevHash: flags["from-hash"] }));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const res = await authRequest(server, "GET", `/manage/audit/verify${suffix}`, token);
    const body = res.body || {};
    if (json) {
      writeStdout(JSON.stringify(body));
    } else {
      writeStdout(
        `chain ${body.valid ? "verified" : "FAILED"}: checked=${body.checked} rows=${body.rows} ` +
          `head=${body.head ? `${body.head.sequence}@${String(body.head.hash).slice(0, 12)}…` : "none"}` +
          `${body.complete === false ? " (partial: only a prefix was read)" : ""}` +
          `${body.reason ? ` reason=${body.reason}` : ""}` +
          `${body.tailDeletionVerifiable ? "" : " (no external checkpoint: tail deletion not provable)"}`
      );
    }
    if (res.status !== 200) {
      throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `audit verify failed with status ${res.status}`);
    }
    if (body.valid !== true) process.exitCode = 1;
    return;
  }

  if (action === "checkpoint") {
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const res = await authRequest(server, "POST", `/manage/audit/checkpoint${suffix}`, token, {});
    if (res.status !== 200 || !res.body || !res.body.checkpoint) {
      throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `audit checkpoint failed with status ${res.status}`);
    }
    const target = flags.path || path.join(workspace, `audit-checkpoint-${res.body.checkpoint.sequence}.json`);
    fs.writeFileSync(target, JSON.stringify(res.body.checkpoint, null, 2), { mode: 0o600 });
    writeStdout(json ? JSON.stringify(res.body.checkpoint) : `checkpoint written to ${target} (sequence ${res.body.checkpoint.sequence}, mode 0600; store it outside the audit database)`);
    return;
  }

  // export
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const res = await authRequest(server, "GET", `/manage/audit/export${suffix}`, token);
  if (res.status !== 200 || !res.body) {
    throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `audit export failed with status ${res.status}`);
  }
  const target = flags.path || path.join(workspace, `audit-export-${Date.now()}.json`);
  fs.writeFileSync(target, JSON.stringify(res.body, null, 2), { mode: 0o600 });
  writeStdout(
    json
      ? JSON.stringify({ file: target, count: res.body.count, verified: res.body.verified })
      : `exported ${res.body.count} audit rows to ${target} (mode 0600; verified=${res.body.verified})`
  );
}

// Encryption key ring status and rotation (review-07 §3, ADR-0034). The CLI
// only reads versions, counts and ids; it never sees key material or
// ciphertext.
async function runKeysCommand(positionals, flags, workspace, json) {
  const action = positionals[1];
  if (!["status", "rotate"].includes(action)) {
    throw new Error(action ? `Unknown command: keys ${action}` : "Unknown command: keys");
  }
  const server = resolveServer(workspace, flags);
  const token = requireManageToken(flags);
  if (action === "status") {
    const res = await authRequest(server, "GET", "/manage/keys", token);
    if (res.status !== 200) {
      throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `keys status failed with status ${res.status}`);
    }
    if (json) {
      writeStdout(JSON.stringify(res.body));
    } else {
      writeStdout(
        `key ring ${res.body.configured ? "configured" : "not configured"}` +
          `${res.body.configured ? ` active=${res.body.activeVersion} versions=[${(res.body.versions || []).join(", ")}]` : ""}` +
          ` datasources=${res.body.datasources ? res.body.datasources.total : 0}` +
          `${res.body.residualOldVersions && res.body.residualOldVersions.length ? ` residual=${res.body.residualOldVersions.length}` : ""}`
      );
    }
    return;
  }
  const res = await authRequest(server, "POST", "/manage/keys/rotate", token, {});
  if (res.status !== 200) {
    throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `keys rotate failed with status ${res.status}`);
  }
  const summary = res.body;
  if (json) {
    writeStdout(JSON.stringify(summary));
  } else {
    writeStdout(
      `rotation complete: active=${summary.activeVersion} total=${summary.total} rotated=${summary.rotated.length} ` +
        `alreadyActive=${summary.alreadyActive.length} failed=${summary.failed.length} residual=${summary.residualOldVersions.length}`
    );
  }
  if (summary.failed.length > 0 || summary.residualOldVersions.length > 0) {
    process.exitCode = 1;
  }
}

async function runJobsCommand(positionals, flags, workspace, json) {
  const action = positionals[1];
  if (!["status", "run"].includes(action)) {
    throw new Error(action ? `Unknown command: jobs ${action}` : "Unknown command: jobs");
  }
  const server = resolveServer(workspace, flags);
  const token = requireManageToken(flags);

  if (action === "status") {
    const res = await authRequest(server, "GET", "/manage/system/jobs", token);
    if (res.status !== 200) {
      throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `jobs status failed with status ${res.status}`);
    }
    if (json) {
      writeStdout(JSON.stringify(res.body));
      return;
    }
    const jobs = (res.body.jobs && res.body.jobs.jobs) || [];
    const mode = (res.body.jobs && res.body.jobs.mode) || (res.body.cluster && res.body.cluster.mode) || "unknown";
    writeStdout(`mode=${mode} running=${Boolean(res.body.jobs && res.body.jobs.schedule && res.body.jobs.schedule.running)}`);
    for (const job of jobs) {
      writeStdout(
        `  ${job.name}: configured=${Boolean(job.configured)} scheduled=${Boolean(job.scheduled)} intervalMs=${job.intervalMs ?? "-"}`
      );
    }
    return;
  }

  // `jobs run <name>`: the operator-triggered sync (review-05 §3). The job name
  // is required — running "whatever is due" would make the command's effect
  // depend on the clock.
  const name = positionals[2];
  if (!name) {
    throw new Error("Usage: dataapi jobs run <name>");
  }
  const res = await authRequest(server, "POST", `/manage/system/jobs/${encodeURIComponent(name)}/run`, token, {});
  if (res.status !== 200) {
    const message = res.body && res.body.message ? res.body.message : `status ${res.status}`;
    throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `jobs run ${name} failed: ${message}`);
  }
  if (json) {
    writeStdout(JSON.stringify(res.body));
  } else {
    writeStdout(`ran job ${res.body.job}: ${JSON.stringify(res.body.outcome)}`);
  }
}

/**
 * Author-token lifecycle (G3). `issue` and `rotate` both accept the same
 * source-address binding and lifetime knobs, so a rotated token can be given a
 * fresh expiry without silently dropping the network it was bound to (rotation
 * keeps the old binding unless `--ip-allowlist` replaces it).
 */
async function runTokensCommand(positionals, flags, workspace, json) {
  const action = positionals[1];
  if (!["issue", "rotate"].includes(action)) {
    throw new Error(action ? `Unknown command: tokens ${action}` : "Unknown command: tokens");
  }
  const server = resolveServer(workspace, flags);
  const token = requireManageToken(flags);

  const ipAllowlist =
    flags["ip-allowlist"] === undefined
      ? undefined
      : String(flags["ip-allowlist"])
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
  const body = { name: flags.name };
  if (flags["ttl-days"] !== undefined) {
    const ttlDays = Number(flags["ttl-days"]);
    if (!Number.isInteger(ttlDays) || ttlDays <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "--ttl-days must be a positive integer");
    }
    body.ttlDays = ttlDays;
  }
  if (ipAllowlist !== undefined) body.ipAllowlist = ipAllowlist;

  let res;
  if (action === "issue") {
    const accountId = flags.account;
    if (!accountId) throw new Error("Usage: dataapi tokens issue --account <id> [--name <label>] [--ttl-days <n>] [--ip-allowlist <ip,ip>]");
    res = await authRequest(server, "POST", "/manage/tokens", token, { ...body, accountId });
  } else {
    const tokenId = positionals[2];
    if (!tokenId) throw new Error("Usage: dataapi tokens rotate <tokenId> [--name <label>] [--ttl-days <n>] [--ip-allowlist <ip,ip>]");
    res = await authRequest(server, "POST", `/manage/tokens/${encodeURIComponent(tokenId)}/rotate`, token, body);
  }
  if (res.status !== 200) {
    const message = res.body && res.body.message ? res.body.message : `status ${res.status}`;
    throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, `tokens ${action} failed: ${message}`);
  }
  if (json) {
    writeStdout(JSON.stringify(res.body));
    return;
  }
  const issued = res.body;
  writeStdout(
    `${action === "issue" ? "issued" : "rotated"} token ${issued.id}` +
      `${issued.previousTokenId ? ` (replaced ${issued.previousTokenId})` : ""}` +
      ` for ${issued.accountId} kind=${issued.tokenKind} expiresAt=${issued.expiresAt}` +
      `${issued.ipAllowlist && issued.ipAllowlist.length ? ` ipAllowlist=[${issued.ipAllowlist.join(", ")}]` : ""}`
  );
  // The secret is shown exactly once: it is never retrievable afterwards.
  writeStdout(`token (store it now, it is not shown again): ${issued.rawToken}`);
}

function resolveServerAndToken(workspace, flags) {
  let server = typeof flags.server === "string" ? flags.server : undefined;
  if (!server) {
    const studioFile = path.join(workspace, "studio.yaml");
    if (fs.existsSync(studioFile)) {
      try {
        const parsed = yaml.parse(fs.readFileSync(studioFile, "utf8"));
        if (parsed && parsed.server) {
          server = parsed.server;
        }
      } catch (_) {}
    }
    if (!server) {
      server = process.env.DATAAPI_SERVER;
    }
  }

  const token = flags.token || process.env.DATAAPI_TOKEN || readStoredToken(flags);

  if (!server) {
    throw new KernelError(
      CODES.SQLAPI_CONFIG_INVALID || "SQLAPI_CONFIG_INVALID",
      "Server address required (use --server, DATAAPI_SERVER, or studio.yaml server:)"
    );
  }
  if (!token) {
    throw new KernelError(
      CODES.SQLAPI_UNAUTHENTICATED,
      "Author token required (use --token or DATAAPI_TOKEN)"
    );
  }

  return { server: server.replace(/\/+$/, ""), token };
}

async function manageRequest({ server, token, method = "GET", path, body = null }) {
  const url = `${server}${path}`;
  const headers = {
    Authorization: `Bearer ${token}`
  };
  if (body != null) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const code = data?.code || (res.status === 401 ? CODES.SQLAPI_UNAUTHENTICATED : CODES.SQLAPI_VALIDATION_FAILED);
    const err = new KernelError(code, data?.message || `HTTP ${res.status}: ${res.statusText}`, data?.details);
    err.status = res.status;
    throw err;
  }
  return data;
}

function writeStdout(text) {
  fs.writeSync(process.stdout.fd, `${text}\n`);
}

function writeStderr(text) {
  fs.writeSync(process.stderr.fd, `${text}\n`);
}

function formatHuman(result) {
  if (result == null) return "ok";
  if (result.localUnverified) {
    if (result.version) {
      return `${result.id} published as version ${result.version} [local, unverified]`;
    }
    return `${result.id} approved [local, unverified]`;
  }
  if (Array.isArray(result)) {
    return result
      .map((row) => {
        if (row.registry) return [row.name, row.version, row.registry, row.lock].join("\t");
        if (row.operation && row.defaultAction) {
          return [row.operation, row.defaultAction, row.warning, row.approval].join("\t");
        }
        if (row.code && row.when) return [row.code, row.when].join("\t");
        if (row.id && row.state && row.definitionHash) {
          return [row.id, row.apiId || "", row.state, row.definitionHash].filter(Boolean).join("\t");
        }
        return [row.id, row.name, row.status].filter((part) => part != null).join("\t");
      })
      .join("\n") || "(none)";
  }
  if (result.holder) return [result.holder, result.expiresAt].filter(Boolean).join("\t");
  if (result.status && Array.isArray(result.resultRows)) {
    return [result.status, result.rows ? `${result.rows} rows` : null].filter(Boolean).join("\t");
  }
  if (result.status && result.messages) {
    return [result.status, ...result.messages].join("\n");
  }
  if (result.candidate) {
    return [result.candidate.id, result.candidate.state, result.candidate.definitionHash].join("\t");
  }
  if (result.id && result.state) {
    return [result.id, result.state, result.definitionHash].filter(Boolean).join("\t");
  }
  if (result.id) return String(result.id);
  return JSON.stringify(result, null, 2);
}

function failValidation(result) {
  throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, (result.messages || []).join(" "), {
    messages: result.messages,
    ...(result.details || {})
  });
}

function dispatch(kernel, positionals, flags, workspace) {
  const [group, action, target] = positionals;

  if (group === "api") {
    switch (action) {
      case "list":
        return kernel.listApis({ query: flags.query, status: flags.status });
      case "show":
        return kernel.loadApi(requireId(target));
      case "init":
        return kernel.createApi({
          name: flags.name,
          path: flags.path,
          method: flags.method,
          operation: flags.operation,
          id: flags.id
        });
      case "save":
        return kernel.saveDefinition(requireId(target));
      case "validate": {
        const result = kernel.validate(requireId(target));
        if (result.status === "Failed") failValidation(result);
        return result;
      }
      case "debug": {
        const id = requireId(target);
        if (flags.server) {
          const { server, token } = resolveServerAndToken(workspace, flags);
          return manageRequest({
            server,
            token,
            method: "POST",
            path: `/manage/apis/${id}/debug`,
            body: {
              params: parseParams(flags.params),
              fields: flags.fields
            }
          });
        }
        const result = kernel.debug(id, undefined, {
          params: parseParams(flags.params),
          fields: flags.fields
        });
        if (result.status === "Blocked" || result.code) {
          throw new KernelError(result.code || CODES.SQLAPI_VALIDATION_FAILED, "Debug run blocked", {
            ...(result.details || {})
          });
        }
        return result;
      }
      case "diff":
        return kernel.diff(requireId(target));
      case "submit":
        return kernel.submitReview(requireId(target));
      case "approve": {
        const id = requireId(target);
        if (flags.server) {
          const { server, token } = resolveServerAndToken(workspace, flags);
          return manageRequest({
            server,
            token,
            method: "POST",
            path: `/manage/candidates/${id}/approve`,
            body: { comment: flags.comment || "" }
          });
        }
        const res = kernel.approve(id);
        return { ...res, localUnverified: true };
      }
      case "request-changes":
        return kernel.requestChanges(requireId(target));
      case "schedule":
        return kernel.schedule(requireId(target));
      case "publish": {
        const id = requireId(target);
        const res = kernel.publish(id);
        return { ...res, localUnverified: true };
      }
      case "propose": {
        const id = requireId(target);
        const loaded = kernel.loadApi(id);
        const { server, token } = resolveServerAndToken(workspace, flags);
        return manageRequest({
          server,
          token,
          method: "POST",
          path: `/manage/apis/${id}/candidates`,
          body: {
            definition: {
              api: loaded.api,
              sql: loaded.sql,
              params: loaded.params,
              fields: loaded.fields
            }
          }
        });
      }
      case "activate": {
        const id = requireId(target);
        const { server, token } = resolveServerAndToken(workspace, flags);
        return manageRequest({
          server,
          token,
          method: "POST",
          path: `/manage/candidates/${id}/activate`
        });
      }
      case "rollback": {
        const id = requireId(target);
        if (flags.server || process.env.DATAAPI_SERVER) {
          const { server, token } = resolveServerAndToken(workspace, flags);
          return manageRequest({
            server,
            token,
            method: "POST",
            path: `/manage/apis/${id}/rollback`,
            body: {
              toReleaseNo: flags.to !== undefined ? Number(flags.to) : undefined
            }
          });
        }
        return kernel.rollback(id, undefined, {
          toVersion: flags.to !== undefined ? Number(flags.to) : undefined,
          restoreDraft: Boolean(flags.restoreDraft)
        });
      }
      default:
        throw new Error(action ? `Unknown command: api ${action}` : "Unknown command: api");
    }
  }

  if (group === "candidate") {
    switch (action) {
      case "list": {
        const { server, token } = resolveServerAndToken(workspace, flags);
        const q = flags.state ? `?state=${encodeURIComponent(flags.state)}` : "";
        return manageRequest({
          server,
          token,
          method: "GET",
          path: `/manage/candidates${q}`
        });
      }
      case "show": {
        const id = requireId(target);
        const { server, token } = resolveServerAndToken(workspace, flags);
        return manageRequest({
          server,
          token,
          method: "GET",
          path: `/manage/candidates/${id}`
        });
      }
      case "approve": {
        const id = requireId(target);
        const { server, token } = resolveServerAndToken(workspace, flags);
        return manageRequest({
          server,
          token,
          method: "POST",
          path: `/manage/candidates/${id}/approve`,
          body: { comment: flags.comment || "" }
        });
      }
      case "activate": {
        const id = requireId(target);
        const { server, token } = resolveServerAndToken(workspace, flags);
        return manageRequest({
          server,
          token,
          method: "POST",
          path: `/manage/candidates/${id}/activate`
        });
      }
      default:
        throw new Error(action ? `Unknown command: candidate ${action}` : "Unknown command: candidate");
    }
  }

  if (group === "gov") {
    switch (action) {
      case "packages":
        return kernel.listPackages();
      case "policies":
        return kernel.listPolicies();
      case "errors":
        return kernel.listErrorCodes();
      default:
        throw new Error(action ? `Unknown command: gov ${action}` : "Unknown command: gov");
    }
  }

  if (group === "lock") {
    const id = requireId(target);
    switch (action) {
      case "acquire":
        return kernel.acquireLock(id);
      case "renew":
        return kernel.renewLock(id);
      case "release":
        kernel.releaseLock(id);
        return { id };
      case "break":
        kernel.breakLock(id);
        return { id };
      case "status":
        return kernel.loadApi(id).lock;
      default:
        throw new Error(action ? `Unknown command: lock ${action}` : "Unknown command: lock");
    }
  }

  throw new Error(group ? `Unknown command: ${positionals.join(" ")}` : "Unknown command");
}

async function main(argv = []) {
  const json = wantsJson(argv);
  try {
    const { flags, positionals } = parseArgs(argv);
    const workspace = path.resolve(flags.workspace || process.cwd());
    const actor = resolveActor(flags);

    if (positionals[0] === "serve") {
      const port = flags.port === undefined ? 4173 : Number(flags.port);
      return startServer({ workspace, port, actor }).then(({ url }) => {
        writeStdout(`Listening on ${url}`);
      }).catch((err) => {
        const message = err && err.message ? err.message : String(err);
        if (json) writeStdout(JSON.stringify({ message }));
        else writeStderr(message);
        process.exit(1);
      });
    }

    if (positionals[0] === "server" && positionals[1] === "start") {
      const { createStudioServer } = require("../server");
      const { loadServerConfig, normalizeServerConfig } = require("../server/config");

      const loaded = loadServerConfig(flags.config || null);
      const baseConfig = loaded.config;

      // Command-line flags are merged first, then validated by the same strict
      // normalizer as file/options config, before any store is created. The
      // configured store type is honoured as-is; there is no forced SQLite.
      const config = normalizeServerConfig({
        ...baseConfig,
        ...(flags.role !== undefined ? { role: flags.role } : {}),
        listen: {
          ...baseConfig.listen,
          port: flags.port !== undefined ? Number(flags.port) : baseConfig.listen.port,
          host: flags.host || baseConfig.listen.host,
          allowInsecureHttp: flags.allowInsecureHttp ? true : baseConfig.listen.allowInsecureHttp
        },
        store: overrideStoreFromFlags(baseConfig.store, flags)
      });
      const port = config.listen.port;
      const host = config.listen.host;
      const storeType = config.store.type;

      // The server owns the store it creates, so a failed startup releases its
      // own pool/datasources. Nothing is injected here.
      const serverInstance = createStudioServer({
        config,
        configSource: loaded.source,
        allowInsecureHttp: flags.allowInsecureHttp
      });

      // The signal listeners exist before the first await: a signal during
      // initialisation cancels the start instead of leaving resources behind.
      const controller = createStartupShutdownController(serverInstance);

      let listening;
      try {
        // Bootstrap admin if configured in env or config.
        const bootstrapAdminId = process.env.DATAAPI_BOOTSTRAP_ADMIN || config.bootstrap?.admin;
        if (bootstrapAdminId) {
          const accounts = await serverInstance.store.accounts.list();
          // A signal during the wait must not be followed by a late bootstrap.
          if (controller.cancelledBy) throw startupCancelledError(controller.cancelledBy);
          if (accounts.length === 0) {
            const bootRes = await serverInstance.identity.bootstrapAdmin({ id: bootstrapAdminId });
            writeStderr(`[Bootstrap] Created initial platform-admin: ${bootstrapAdminId}`);
            writeStderr(`[Bootstrap] Author Token: ${bootRes.rawToken}`);
            writeStderr(`[Bootstrap] Store this token in your password manager.`);
          }
        }

        if (controller.cancelledBy) throw startupCancelledError(controller.cancelledBy);

        if (process.env.DATAAPI_DEV_INSECURE === "1") {
          writeStderr("[SECURITY WARNING] Running with DATAAPI_DEV_INSECURE=1. Production security is disabled!");
        }
        if (storeType === "memory") {
          writeStderr("[WARNING] Server running with ephemeral in-memory storage.");
        }

        listening = await serverInstance.listen(port, host);
        // A signal that arrived while listen was settling must never be
        // reported as a successful start.
        if (controller.cancelledBy) throw startupCancelledError(controller.cancelledBy);
      } catch (err) {
        // A failed initialisation/listen must release owned resources before
        // the process reports failure. A close that also fails is reported as
        // an unconfirmed shutdown; the original startup error is preserved.
        const closeFailure = await controller.shutdown();
        const cancelled = controller.cancelledBy;
        controller.dispose();
        const original = err && err.message ? err.message : String(err);
        // The original failure is preserved; when a signal arrived during
        // initialisation, that fact leads so the cancellation is unmistakable.
        const message = cancelled
          ? `Startup cancelled by ${cancelled} before the server started (${original})`
          : original;
        if (closeFailure) {
          if (json) {
            writeStdout(JSON.stringify({ message, shutdownUnconfirmed: describeShutdownError(closeFailure) }));
          } else {
            writeStderr(message);
            writeStderr(`[Server] Shutdown was not confirmed: ${describeShutdownError(closeFailure)}`);
          }
        } else if (json) {
          writeStdout(JSON.stringify({ message }));
        } else {
          writeStderr(message);
        }
        process.exitCode = 1;
        return;
      }
      controller.markStarted();
      writeStdout(`Studio Server listening on ${listening.url}`);

      // Bounded graceful shutdown: the process ends naturally once the HTTP
      // server and every owned resource have been released. There is no
      // premature process.exit that could skip the draining work. The already
      // registered listeners stay in place for the running server.
      return;
    }

    if (positionals[0] === "demo") {
      const { startDemoServer } = require("../demo/demo-server");
      const port = flags.port !== undefined ? Number(flags.port) : 4174;
      const host = flags.host || "127.0.0.1";
      const demo = await startDemoServer({ host, port, quiet: Boolean(json) });
      if (json) {
        writeStdout(
          JSON.stringify({
            url: demo.url,
            adminToken: demo.adminToken,
            reviewerToken: demo.reviewerToken,
            aliceToken: demo.aliceToken,
            bobToken: demo.bobToken,
            consumerId: demo.consumerId,
            consumerSecret: demo.consumerSecret
          })
        );
      }
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        try {
          await demo.close();
        } finally {
          process.exit(0);
        }
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }

    if (positionals[0] === "server" && positionals[1] === "bootstrap") {
      const { createStudioServer } = require("../server");
      const { loadServerConfig, normalizeServerConfig } = require("../server/config");

      const loaded = loadServerConfig(flags.config || null);
      const config = normalizeServerConfig({
        ...loaded.config,
        store: overrideStoreFromFlags(loaded.config.store, flags)
      });

      const adminId = flags.admin || positionals[2] || "admin";
      // The server owns the configured store, so the close below releases a
      // real store/pool instead of letting the process exit first.
      const serverInstance = createStudioServer({
        config,
        configSource: loaded.source,
        allowInsecureHttp: flags.allowInsecureHttp
      });

      // Same guard as `server start`: a signal during bootstrap must release
      // the already-created store instead of leaving it open.
      const controller = createStartupShutdownController(serverInstance);

      try {
        if (serverInstance.ready && typeof serverInstance.ready.then === "function") {
          await serverInstance.ready;
        }
        if (controller.cancelledBy) throw startupCancelledError(controller.cancelledBy);
        const result = await serverInstance.identity.bootstrapAdmin({ id: adminId });
        if (flags.tokenFile) {
          fs.writeFileSync(flags.tokenFile, result.rawToken, { mode: 0o600 });
          writeStderr(`[Bootstrap] Successfully created initial admin account: ${result.account.id}`);
          writeStderr(`[Bootstrap] Author Token written to ${flags.tokenFile} (mode 0600)`);
        } else if (json) {
          writeStdout(JSON.stringify({ account: result.account, rawToken: result.rawToken }));
        } else {
          writeStderr(`Successfully bootstrapped initial admin account: ${result.account.id}`);
          writeStderr(`One-time platform-admin Author Token: ${result.rawToken}`);
          writeStderr(`(Store this token securely in a password manager; it will not be displayed again)`);
        }
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          writeStderr((err && err.message) || String(err));
        }
        process.exitCode = 1;
      }

      // A signal that arrived during the bootstrap: the account (and its
      // one-time token, already printed above) may exist, so it is reported
      // truthfully rather than silently reported as a clean success.
      if (controller.cancelledBy) {
        writeStderr(
          `[Bootstrap] Cancelled by ${controller.cancelledBy}; any account/token reported above remains valid.`
        );
        process.exitCode = 1;
      }

      // The close must be awaited *and* its failure must be observable: a
      // swallowed finally-error would report success while the store/pool was
      // never released.
      const closeFailure = await controller.shutdown();
      controller.dispose();
      if (closeFailure) {
        writeStderr(`[Bootstrap] Store shutdown was not confirmed: ${describeShutdownError(closeFailure)}`);
        process.exitCode = 1;
      }
      return;
    }

    if (positionals[0] === "login" || positionals[0] === "logout" || positionals[0] === "whoami") {
      try {
        await runAuthCommand(positionals, flags, workspace, json);
        process.exit(0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    if (positionals[0] === "audit") {
      try {
        await runAuditCommand(positionals, flags, workspace, json);
        process.exit(process.exitCode || 0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    if (positionals[0] === "pull" || positionals[0] === "push" || positionals[0] === "sync") {
      try {
        const { pullFromServer, pushToServer, syncWorkspace } = require("./sync.ts");
        const { server, token } = resolveServerAndToken(workspace, flags);
        const apiIds = flags.apis.length ? flags.apis : positionals.slice(1).filter(Boolean);
        let result;
        if (positionals[0] === "pull") {
          result = await pullFromServer({
            manageRequest,
            server,
            token,
            workspace,
            apiIds,
            includeCandidates: Boolean(flags.includeCandidates),
            dryRun: Boolean(flags.dryRun)
          });
        } else if (positionals[0] === "push") {
          result = await pushToServer({
            manageRequest,
            server,
            token,
            workspace,
            apiIds,
            dryRun: Boolean(flags.dryRun)
          });
        } else {
          if (flags.prefer !== undefined && flags.prefer !== "server" && flags.prefer !== "local") {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "--prefer must be 'server' or 'local'");
          }
          result = await syncWorkspace({
            manageRequest,
            server,
            token,
            workspace,
            apiIds,
            includeCandidates: Boolean(flags.includeCandidates),
            dryRun: Boolean(flags.dryRun),
            apply: Boolean(flags.apply),
            prefer: flags.prefer
          });
        }
        writeStdout(json ? JSON.stringify(result, null, 2) : formatHuman(result));
        const hasErrors = Array.isArray(result?.errors) && result.errors.length > 0;
        process.exit(hasErrors ? 1 : 0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    if (positionals[0] === "keys") {
      try {
        await runKeysCommand(positionals, flags, workspace, json);
        process.exit(process.exitCode || 0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    if (positionals[0] === "tokens") {
      try {
        await runTokensCommand(positionals, flags, workspace, json);
        process.exit(process.exitCode || 0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    if (positionals[0] === "jobs") {
      try {
        await runJobsCommand(positionals, flags, workspace, json);
        process.exit(process.exitCode || 0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          const message = err && err.message ? err.message : String(err);
          if (json) writeStdout(JSON.stringify({ message }));
          else writeStderr(message);
        }
        process.exit(1);
      }
    }

    const kernel = createKernel(workspace, actor ? { actor } : {});
    const handleResult = (result) => {
      writeStdout(json ? JSON.stringify(result ?? null) : formatHuman(result));
      process.exit(0);
    };
    const handleError = (err) => {
      if (err instanceof KernelError) {
        writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
      } else {
        const message = err && err.message ? err.message : String(err);
        if (json) writeStdout(JSON.stringify({ message }));
        else writeStderr(message);
      }
      process.exit(1);
    };

    const result = dispatch(kernel, positionals, flags, workspace);
    if (result && typeof result.then === "function") {
      return result.then(handleResult).catch(handleError);
    }
    handleResult(result);
  } catch (err) {
    if (err instanceof KernelError) {
      writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
    } else {
      const message = err && err.message ? err.message : String(err);
      if (json) writeStdout(JSON.stringify({ message }));
      else writeStderr(message);
    }
    process.exit(1);
  }
}

module.exports = { main };
