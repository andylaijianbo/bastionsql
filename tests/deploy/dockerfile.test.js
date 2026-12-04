"use strict";

// The deployment image and the single-host Compose file, checked as parsed
// instructions rather than as text (roadmap Phase 5).
//
// `docker build` is the real gate and runs in the CI `container` job; there is
// no Docker engine in the authoring environment. What can be checked here is
// the part that a text search gets wrong: the instruction stream, its order,
// its flags, and whether the command the image runs is a command the CLI
// actually implements. A Dockerfile that looks right in a diff can still copy
// nothing, run as root, or health-check a port nothing listens on — that last
// one was a real defect in this file, found by the check below.
//
// The parser is installed in its own directory (tools/dockerfile) and loaded
// from there: the project's own dependencies do not grow for a test-only tool.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");

const REPO = path.resolve(__dirname, "..", "..");
const DOCKERFILE = path.join(REPO, "deploy", "Dockerfile");
const COMPOSE = path.join(REPO, "deploy", "docker-compose.yml");
const TOOL = path.join(REPO, "tools", "dockerfile");
const MANIFEST = path.join(TOOL, "node_modules", "dockerfile-ast", "package.json");
const PINNED_VERSION = "0.7.1";

function loadParser() {
  if (!fs.existsSync(MANIFEST)) {
    assert.fail(`the Dockerfile parser is not installed; run: node tools/dockerfile/install.js (pins dockerfile-ast@${PINNED_VERSION})`);
  }
  assert.equal(JSON.parse(fs.readFileSync(MANIFEST, "utf8")).version, PINNED_VERSION);
  const { DockerfileParser } = require(path.join(TOOL, "node_modules", "dockerfile-ast"));
  return DockerfileParser.parse(fs.readFileSync(DOCKERFILE, "utf8"));
}

function instructions(keyword) {
  return loadParser()
    .getInstructions()
    .filter((instruction) => instruction.getKeyword() === keyword);
}

function values(instruction) {
  return instruction.getArguments().map((argument) => argument.value);
}

/** A JSON-form instruction's arguments, parsed from the source text. */
function jsonArguments(instruction) {
  return JSON.parse(instruction.getArgumentsContent());
}

function flags(instruction) {
  return Object.fromEntries(instruction.getFlags().map((flag) => [flag.getName(), flag.getValue()]));
}

test("the pinned parser is the one this suite runs", () => {
  const pinned = JSON.parse(fs.readFileSync(path.join(TOOL, "package.json"), "utf8"));
  assert.equal(pinned.dependencies["dockerfile-ast"], PINNED_VERSION);
  const lock = JSON.parse(fs.readFileSync(path.join(TOOL, "package-lock.json"), "utf8"));
  assert.equal(lock.packages["node_modules/dockerfile-ast"].version, PINNED_VERSION);
  assert.ok(fs.existsSync(path.join(TOOL, "install.js")), "an isolated install script must exist");
});

test("the image starts from a pinned Node runtime and copies the real application", () => {
  const from = instructions("FROM");
  assert.equal(from.length, 1, "one base image");
  // A moving tag would make two builds of the same commit different images.
  assert.match(values(from[0])[0], /^node:22-bookworm-slim$/);

  const copies = instructions("COPY").map((instruction) => values(instruction));
  // The dependency layer is installed from the lockfile alone, so a source
  // change does not re-run the install.
  assert.deepEqual(copies[0], ["package.json", "package-lock.json", "./"]);
  // Everything the server needs at runtime is copied: the CLI entry point the
  // ENTRYPOINT names, the server tree, and the workbench assets.
  const copied = copies.flat();
  for (const required of ["src", "index.html", "styles.css", "app.js"]) {
    assert.ok(copied.includes(required), `${required} must be copied into the image`);
  }
  assert.ok(copied.includes("package-lock.json"), "the lockfile must be copied so the install is reproducible");

  // The install runs before the source is copied (cache), and it never runs a
  // dependency's install script.
  const order = loadParser().getInstructions().map((instruction) => instruction.getKeyword());
  const installIndex = order.findIndex((keyword, index) => keyword === "RUN" && values(loadParser().getInstructions()[index]).includes("ci"));
  const sourceIndex = order.indexOf("COPY", order.indexOf("COPY") + 1);
  assert.ok(installIndex > 0 && installIndex < sourceIndex, "the dependency install must precede the source copy");
  const install = loadParser().getInstructions()[installIndex];
  const installValues = values(install);
  assert.ok(installValues.includes("--omit=dev"), "dev dependencies must not ship");
  assert.ok(installValues.includes("--ignore-scripts"), "no dependency install script may run in the build");
});

test("the image runs as the non-root user and declares the real port and data volume", () => {
  const order = loadParser().getInstructions();
  const keywords = order.map((instruction) => instruction.getKeyword());
  const user = instructions("USER");
  assert.equal(user.length, 1);
  assert.equal(values(user[0])[0], "node");
  assert.notEqual(values(user[0])[0], "root");
  // Dropping privileges only matters after the privileged steps, and the
  // process must be the non-root user when it starts.
  assert.ok(keywords.lastIndexOf("USER") > keywords.lastIndexOf("RUN"), "USER must come after the last RUN");
  assert.equal(keywords[keywords.length - 1], "ENTRYPOINT", "the entry point is the last instruction");

  assert.deepEqual(instructions("EXPOSE").map(values), [["4174"]]);
  const volumes = instructions("VOLUME").map(jsonArguments).flat();
  assert.deepEqual(volumes, ["/data"]);
});

test("the entry point is a command the CLI implements, reading the file the deployment mounts", () => {
  const [entrypoint] = instructions("ENTRYPOINT");
  const command = jsonArguments(entrypoint);
  assert.deepEqual(command, ["node", "src/cli/bin.js", "server", "start", "--config", "/etc/dataapi/studio-server.yaml"]);
  // The file it is told to read is the file both deployment paths mount.
  const configPath = command[command.indexOf("--config") + 1];
  assert.equal(configPath, "/etc/dataapi/studio-server.yaml");
  assert.ok(fs.existsSync(path.join(REPO, "deploy", "studio-server.example.yaml")), "the documented configuration must exist");
  // `server start` is dispatched by the real CLI, not merely a plausible word.
  const cli = fs.readFileSync(path.join(REPO, "src", "cli", "dataapi.js"), "utf8");
  assert.match(cli, /positionals\[0\] === "server" && positionals\[1\] === "start"/);
  // The bin shim is the file the entry point runs.
  assert.ok(fs.existsSync(path.join(REPO, command[1])));
});

test("the health check probes the endpoint the server serves, on the port it listens on", () => {
  const [healthcheck] = instructions("HEALTHCHECK");
  const parsed = flags(healthcheck);
  assert.equal(parsed.interval, "30s");
  assert.equal(parsed.timeout, "5s");
  assert.equal(parsed["start-period"], "20s");
  assert.equal(parsed.retries, "3");
  const command = values(healthcheck).join(" ");
  assert.match(command, /\/readyz/, "the readiness endpoint, not just a liveness one");
  // The port must be the one the server's own configuration uses. A literal
  // would leave a deployment on any other `listen.port` permanently unhealthy,
  // and the server reads no port environment variable to fall back on.
  assert.match(command, /loadServerConfig/, "the check must read the real configuration loader");
  assert.match(command, /config\.listen\.port/, "the check must probe the configured port");
  assert.doesNotMatch(command, /127\.0\.0\.1:4174/, "the health check must not hardcode the default port");
  assert.doesNotMatch(command, /DATAAPI_PORT/, "nothing reads a DATAAPI_PORT, so probing it would be a check on the wrong port");
  // The check defaults to the file the entry point is told to read.
  const [entrypoint] = instructions("ENTRYPOINT");
  const entry = jsonArguments(entrypoint);
  const entryConfig = entry[entry.indexOf("--config") + 1];
  assert.ok(command.includes(entryConfig), "the health check must default to the entry point's configuration path");
  // The loader resolves that file to a real port, so the derived probe is not
  // vacuous: the example configuration parses through the same code path.
  const { loadServerConfig } = require(path.join(REPO, "src", "server", "config.js"));
  const example = yaml.parse(fs.readFileSync(path.join(REPO, "deploy", "studio-server.example.yaml"), "utf8"));
  const { config } = loadServerConfig(path.join(REPO, "deploy", "studio-server.example.yaml"), {});
  assert.equal(config.listen.port, example.listen.port);
  // /readyz exists in the server's ops surface wired by src/server/http/index.js.
  const http = fs.readFileSync(path.join(REPO, "src", "server", "http", "index.js"), "utf8");
  const ops = fs.readFileSync(path.join(REPO, "src", "surfaces", "ops", "routes.ts"), "utf8");
  assert.match(http, /createOps(?:Routes|Handler)|surfaces\/ops\/routes/);
  assert.match(ops, /\/readyz/);
});

test("the Compose service keeps the posture the deployment requires", () => {
  const compose = yaml.parse(fs.readFileSync(COMPOSE, "utf8"));
  const server = compose.services.server;
  // It builds the image this suite just checked, from the repository root.
  assert.equal(server.build.dockerfile, "deploy/Dockerfile");
  assert.equal(server.build.context, "..");
  // The configuration is mounted read-only at the path the entry point reads.
  assert.ok(
    server.volumes.some((volume) => volume.endsWith(":/etc/dataapi/studio-server.yaml:ro")),
    "the configuration must be mounted read-only where the entry point reads it"
  );
  // A read-only root filesystem needs the one writable path the server uses.
  assert.equal(server.read_only, true);
  assert.ok(server.tmpfs.includes("/tmp/dataapi"), "the tmp path must be writable on a read-only root");
  assert.ok(server.security_opt.includes("no-new-privileges:true"));
  // Secrets are named, never literal in a file the image ships: the values here
  // are explicit placeholders, and the server refuses to start without them.
  for (const name of ["DATAAPI_SECRET_KEY", "DATAAPI_PARAM_HASH_KEY"]) {
    assert.match(server.environment[name], /change-me/, `${name} must be an obvious placeholder, not a real value`);
  }
  // Every environment variable the mounted configuration references by name
  // must be provided here. Startup refuses to run while one is unset, so a
  // missing entry is a crash loop rather than a degraded feature.
  const example = yaml.parse(fs.readFileSync(path.join(REPO, "deploy", "studio-server.example.yaml"), "utf8"));
  const referenced = [example.store.urlEnv, example.secrets.secretKeyEnv, example.secrets.paramHashKeyEnv];
  for (const provider of example.identity?.providers || []) {
    if (provider.bindPasswordEnv) referenced.push(provider.bindPasswordEnv);
  }
  for (const name of referenced.filter(Boolean)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(server.environment, name),
      `compose must provide ${name}: the mounted configuration references it and startup refuses to run without it`
    );
  }
  // The service waits for the database it declares a dependency on.
  assert.equal(server.depends_on.postgres.condition, "service_healthy");
  assert.ok(compose.services.postgres.healthcheck.test.join(" ").includes("pg_isready"));
  // The published port is the port the configuration listens on.
  assert.deepEqual(server.ports, [`${example.listen.port}:${example.listen.port}`]);
});
