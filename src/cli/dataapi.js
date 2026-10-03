const fs = require("node:fs");
const path = require("node:path");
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
  "name",
  "path",
  "method",
  "operation",
  "id",
  "status",
  "query"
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
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown option --${name}`);
    }
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Option --${name} requires a value`);
      }
      i += 1;
    }
    if (name === "param") flags.params.push(value);
    else if (name === "field") flags.fields.push(value);
    else flags[name] = value;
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

function writeStdout(text) {
  fs.writeSync(process.stdout.fd, `${text}\n`);
}

function writeStderr(text) {
  fs.writeSync(process.stderr.fd, `${text}\n`);
}

function formatHuman(result) {
  if (result == null) return "ok";
  if (Array.isArray(result)) {
    return result
      .map((row) => {
        if (row.registry) return [row.name, row.version, row.registry, row.lock].join("\t");
        if (row.operation && row.defaultAction) {
          return [row.operation, row.defaultAction, row.warning, row.approval].join("\t");
        }
        if (row.code && row.when) return [row.code, row.when].join("\t");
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
  if (result.id) return String(result.id);
  return JSON.stringify(result, null, 2);
}

function failValidation(result) {
  throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, (result.messages || []).join(" "), {
    messages: result.messages,
    ...(result.details || {})
  });
}

function dispatch(kernel, positionals, flags) {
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
        const result = kernel.debug(requireId(target), undefined, {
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
      case "approve":
        return kernel.approve(requireId(target));
      case "request-changes":
        return kernel.requestChanges(requireId(target));
      case "schedule":
        return kernel.schedule(requireId(target));
      case "publish":
        return kernel.publish(requireId(target));
      case "propose": {
        const id = requireId(target);
        const loaded = kernel.loadApi(id);
        const { createPublicationService } = require("../server/publication");
        const { createMemoryStore } = require("../server/store");
        const pub = createPublicationService(createMemoryStore());
        return pub.propose({
          apiId: id,
          definition: {
            api: loaded.api,
            sql: loaded.sql,
            params: loaded.params,
            fields: loaded.fields
          },
          proposedBy: { id: flags.actor || "cli-user" }
        });
      }
      case "rollback":
        return kernel.rollback(requireId(target), undefined, flags.to);
      default:
        throw new Error(action ? `Unknown command: api ${action}` : "Unknown command: api");
    }
  }

  if (group === "candidate") {
    switch (action) {
      case "list":
        return [];
      case "show":
        return { id: requireId(target) };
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

function main(argv = []) {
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

    const result = dispatch(kernel, positionals, flags);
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
