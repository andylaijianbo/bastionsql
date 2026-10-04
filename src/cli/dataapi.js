const fs = require("node:fs");
const path = require("node:path");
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
  "token-file"
]);

function wantsJson(argv) {
  return argv.includes("--json") || argv.some((arg) => arg.startsWith("--json="));
}

function parseArgs(argv) {
  const flags = {
    json: false,
    params: [],
    fields: []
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
    else if (name === "token-file") {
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

  const token = flags.token || process.env.DATAAPI_TOKEN;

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
      const { createStudioServer, validateServerSecrets } = require("../server");
      const { loadServerConfig } = require("../server/config");
      const { createSqliteStore, createMemoryStore } = require("../server/store");
      const { createIdentityService } = require("../server/identity");

      const loaded = loadServerConfig(flags.config || null);
      const config = loaded.config;

      // Allow command-line flags to override specific settings
      const port = flags.port !== undefined ? Number(flags.port) : config.listen.port;
      const host = flags.host || config.listen.host;
      const sqlitePath = flags.db || config.store.path;
      const storeType = flags.ephemeral ? "memory" : config.store.type;

      config.listen.port = port;
      config.listen.host = host;
      config.store.type = storeType;
      config.store.path = sqlitePath;
      if (flags.allowInsecureHttp) {
        config.listen.allowInsecureHttp = true;
      }

      validateServerSecrets(config);

      let store;
      if (storeType === "memory") {
        store = createMemoryStore();
      } else {
        store = createSqliteStore(sqlitePath);
      }

      const identity = createIdentityService(store);

      // Bootstrap admin if configured in env or config
      const bootstrapAdminId = process.env.DATAAPI_BOOTSTRAP_ADMIN || config.bootstrap?.admin;
      if (bootstrapAdminId) {
        const accounts = await store.accounts.list();
        if (accounts.length === 0) {
          const bootRes = await identity.bootstrapAdmin({ id: bootstrapAdminId });
          writeStderr(`[Bootstrap] Created initial platform-admin: ${bootstrapAdminId}`);
          writeStderr(`[Bootstrap] Author Token: ${bootRes.rawToken}`);
          writeStderr(`[Bootstrap] Store this token in your password manager.`);
        }
      }

      const serverInstance = createStudioServer({
        store,
        identity,
        config,
        configSource: loaded.source,
        allowInsecureHttp: flags.allowInsecureHttp
      });

      if (process.env.DATAAPI_DEV_INSECURE === "1") {
        writeStderr("[SECURITY WARNING] Running with DATAAPI_DEV_INSECURE=1. Production security is disabled!");
      }
      if (storeType === "memory") {
        writeStderr("[WARNING] Server running with ephemeral in-memory storage.");
      }

      return serverInstance.listen(port, host).then(({ url }) => {
        writeStdout(`Studio Server listening on ${url}`);
      }).catch((err) => {
        const message = err && err.message ? err.message : String(err);
        if (json) writeStdout(JSON.stringify({ message }));
        else writeStderr(message);
        process.exit(1);
      });
    }

    if (positionals[0] === "server" && positionals[1] === "bootstrap") {
      const { validateServerSecrets } = require("../server");
      const { loadServerConfig } = require("../server/config");
      const { createSqliteStore } = require("../server/store");
      const { createIdentityService } = require("../server/identity");

      const loaded = loadServerConfig(flags.config || null);
      validateServerSecrets(loaded.config);

      const adminId = flags.admin || positionals[2] || "admin";
      const sqlitePath = flags.db || loaded.config.store.path || "dataapi.sqlite";
      const store = createSqliteStore(sqlitePath);
      const identity = createIdentityService(store);

      try {
        const result = await identity.bootstrapAdmin({ id: adminId });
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
        process.exit(0);
      } catch (err) {
        if (err instanceof KernelError) {
          writeStdout(json ? JSON.stringify(err.toJSON()) : `${err.code}: ${err.message}`);
        } else {
          writeStderr(err.message || String(err));
        }
        process.exit(1);
      } finally {
        store.close();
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
