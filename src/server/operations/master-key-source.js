"use strict";

// Where a key ring's key material comes from (roadmap Phase 5, ADR-0034).
//
// The key ring itself (`key-ring.js`) receives finished material and never
// reads the environment. This module is the one place that turns *configuration*
// into *material*, behind a small interface, so an installation can move its
// master keys from environment variables to a file and, later, to a KMS/Vault
// without the key ring or the store changing.
//
// The contract is deliberately the smallest thing that can be implemented by a
// remote secret manager:
//
//   name                              short stable identifier, never a secret
//   describe() -> { name, remote }     facts for a health/status surface only
//   load({ versions }) -> Promise<obj> version -> material, for the asked versions
//   loadSync({ versions })             optional; present only where material can
//                                      be read without I/O waiting (env, file)
//   shutdown() -> Promise<void>        release whatever the source holds
//
// Two local sources are implemented, and they are the defaults:
//
//   * `env`  — one environment variable per key version (the behaviour that
//              shipped with ADR-0034, unchanged)
//   * `file` — one JSON document mapping version -> material, read once
//
// A remote KMS/Vault source is the documented extension point and is NOT
// implemented here: reaching one needs network access, credentials and a trust
// decision that belongs to the operator, not to this repository. An adapter
// implements the contract and registers a factory; `createExternalKeySource`
// refuses to exist without a real `load` function, so a source that is
// "configured" but silently yields nothing is impossible. Because a remote load
// is asynchronous and store construction is not, the material is resolved by
// the caller before startup and passed in — see `resolveMasterKeyMaterial`.

const fs = require("node:fs");
const { OPERATIONS_CODES, OperationsError } = require("./errors");

const KEY_SOURCE_OPTION_KEYS = new Set(["source", "keys", "file", "activeVersion", "legacyVersion"]);
const BUILT_IN_SOURCES = Object.freeze({ env: "env", file: "file" });
// The configuration value that names the not-shipped remote provider family, so
// an operator who writes it gets a message about the extension point instead of
// "unknown source".
const EXTERNAL_SOURCE = "external";

function fail(code, message) {
  return new OperationsError(code, message);
}

function assertNonEmptyString(value, what) {
  if (typeof value !== "string" || value === "") {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, `${what} must be a non-empty string`);
  }
  return value;
}

function assertVersionList(versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, "A non-empty list of key versions is required");
  }
  for (const version of versions) assertNonEmptyString(version, "A key version");
  return versions;
}

function rejectUnknownKeys(object, allowed, what) {
  if (object === undefined || object === null) return {};
  if (typeof object !== "object" || Array.isArray(object)) {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, `${what} must be an object`);
  }
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, `Unknown key in ${what}: '${key}'`);
    }
  }
  return object;
}

/**
 * Key material is never trimmed, decoded or interpreted: whatever the source
 * yields is what the key ring derives from, so the source is the only place that
 * decides what "material" means. An empty value is refused here rather than
 * reaching the ring, where an empty string would otherwise be a legitimate
 * (if useless) derivation input.
 */
function assertMaterial(version, value, origin) {
  if (typeof value !== "string" || value === "") {
    throw fail(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      `key version '${version}' has no material from ${origin}`
    );
  }
  return value;
}

/**
 * The environment-variable source: one variable name per key version.
 *
 * The variable name must already have been validated as a reference (config
 * does that), so a literal secret pasted into the configuration is refused
 * before this source is ever constructed.
 */
function createEnvKeySource(options = {}) {
  rejectUnknownKeys(options, new Set(["env", "keys"]), "an env key source");
  const env = options.env || {};
  const keys = options.keys;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, "The env key source requires a version -> variable name map");
  }
  const byVersion = new Map();
  for (const [version, variableName] of Object.entries(keys)) {
    assertNonEmptyString(version, "A key version");
    assertNonEmptyString(variableName, `The variable name for key version '${version}'`);
    byVersion.set(version, variableName);
  }
  if (byVersion.size === 0) {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, "The env key source requires at least one key version");
  }

  function loadSync({ versions } = {}) {
    const asked = versions === undefined ? [...byVersion.keys()] : assertVersionList(versions);
    const material = {};
    for (const version of asked) {
      const variableName = byVersion.get(version);
      if (variableName === undefined) {
        throw fail(
          OPERATIONS_CODES.KEY_CONFIG_INVALID,
          `key version '${version}' is not mapped to an environment variable`
        );
      }
      // The message names the variable, never its value: a missing key is a
      // configuration error and its log line must stay safe to paste.
      material[version] = assertMaterial(
        version,
        env[variableName],
        `environment variable ${variableName}`
      );
    }
    return material;
  }

  return Object.freeze({
    name: BUILT_IN_SOURCES.env,
    describe: () => ({ name: BUILT_IN_SOURCES.env, remote: false }),
    load: async (request) => loadSync(request),
    loadSync,
    shutdown: async () => {}
  });
}

/**
 * The file source: one JSON document, `{ "<version>": "<material>" }`.
 *
 * The file is read once per `load`, never cached here, so a rotation that
 * rewrites it is picked up by the next process rather than being invisible
 * until a restart of something else. A document that is not an object, a
 * version with no material, or unreadable JSON is a startup failure: a key ring
 * that cannot tell "the file is missing" from "the key is empty" would fail
 * later, at the first decrypt, which is far worse.
 */
function createFileKeySource(options = {}) {
  rejectUnknownKeys(options, new Set(["path", "readFile"]), "a file key source");
  const filePath = assertNonEmptyString(options.path, "A file key source path");
  const readFile = options.readFile || ((target) => fs.readFileSync(target, "utf8"));

  function readMaterial() {
    let text;
    try {
      text = readFile(filePath);
    } catch (error) {
      throw fail(
        OPERATIONS_CODES.KEY_CONFIG_INVALID,
        `the master key file ${filePath} could not be read (${error && error.code ? error.code : "read failed"})`
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(String(text));
    } catch {
      throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, `the master key file ${filePath} is not valid JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw fail(
        OPERATIONS_CODES.KEY_CONFIG_INVALID,
        `the master key file ${filePath} must map a key version to its material`
      );
    }
    return parsed;
  }

  function loadSync({ versions } = {}) {
    const document = readMaterial();
    const asked = versions === undefined ? Object.keys(document) : assertVersionList(versions);
    const material = {};
    for (const version of asked) {
      if (!Object.prototype.hasOwnProperty.call(document, version)) {
        throw fail(
          OPERATIONS_CODES.KEY_CONFIG_INVALID,
          `the master key file ${filePath} has no material for key version '${version}'`
        );
      }
      material[version] = assertMaterial(version, document[version], `the master key file ${filePath}`);
    }
    return material;
  }

  const api = {
    name: BUILT_IN_SOURCES.file,
    describe: () => ({ name: BUILT_IN_SOURCES.file, remote: false }),
    load: async (request) => loadSync(request),
    loadSync,
    shutdown: async () => {}
  };
  return Object.freeze(api);
}

/**
 * The extension point a KMS/Vault adapter implements.
 *
 * `load` is required: without it the source cannot produce anything, and a
 * source that exists but cannot produce material is exactly the failure this
 * interface is meant to make impossible. `describe` is optional and its result
 * is merged into the reported facts; whatever it returns is echoed as-is, so an
 * adapter must not put material or a credential in it.
 */
function createExternalKeySource(options = {}) {
  const name = assertNonEmptyString(options.name, "An external key source name");
  if (name === BUILT_IN_SOURCES.env || name === BUILT_IN_SOURCES.file) {
    throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, `'${name}' is a built-in key source name`);
  }
  if (typeof options.load !== "function") {
    throw fail(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      `the external key source '${name}' has no load function, so it could never produce key material`
    );
  }
  const load = options.load;
  const describe = typeof options.describe === "function" ? options.describe : () => ({});
  const shutdown = typeof options.shutdown === "function" ? options.shutdown : async () => {};

  function validate(versions, material) {
    const asked = versions === undefined ? Object.keys(material || {}) : assertVersionList(versions);
    const result = {};
    for (const version of asked) {
      result[version] = assertMaterial(version, (material || {})[version], `key source '${name}'`);
    }
    return result;
  }

  return {
    name,
    // Facts only. The source's own facts are reported alongside the name and
    // the fact that it is remote, so a status surface can never confuse a
    // remote source with a local one.
    describe: () => ({ ...describe(), name, remote: true }),
    async load({ versions } = {}) {
      return validate(versions, await load({ versions }));
    },
    shutdown: async () => {
      await shutdown();
    }
  };
}

/**
 * Select the source named by configuration.
 *
 * `factories` may extend the built-in names with an adapter's factory. An
 * unknown name is refused with the list of names that do exist, so a typo in a
 * deployment manifest is a startup failure that names the alternatives instead
 * of a mystery at the first decrypt. The value `external` is refused with a
 * message about the extension point, because writing it means an operator
 * expected a remote source to be present and it is not.
 */
function createMasterKeySource(config = {}, options = {}) {
  const settings = rejectUnknownKeys(config, KEY_SOURCE_OPTION_KEYS, "key ring configuration");
  const factories = { ...(options.factories || {}) };
  const factoryNames = [...new Set([...Object.values(BUILT_IN_SOURCES), ...Object.keys(factories)])].sort();
  const name = settings.source === undefined || settings.source === null ? BUILT_IN_SOURCES.env : String(settings.source);

  if (name === BUILT_IN_SOURCES.env) {
    return createEnvKeySource({ env: options.env, keys: settings.keys });
  }
  if (name === BUILT_IN_SOURCES.file) {
    if (settings.file === undefined || settings.file === null) {
      throw fail(OPERATIONS_CODES.KEY_CONFIG_INVALID, "key ring source 'file' requires a 'file' path");
    }
    if (settings.keys !== undefined && settings.keys !== null) {
      // One ring, one origin. Accepting both would silently ignore one of them.
      throw fail(
        OPERATIONS_CODES.KEY_CONFIG_INVALID,
        "key ring source 'file' must not also declare 'keys' (environment variable names)"
      );
    }
    return createFileKeySource({ path: settings.file, readFile: options.readFile });
  }
  if (name === EXTERNAL_SOURCE) {
    throw fail(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      "key ring source 'external' names the KMS/Vault extension point, which this build does not ship; " +
        `use one of: ${factoryNames.join(", ")}, or register an adapter factory`
    );
  }
  const factory = factories[name];
  if (typeof factory !== "function") {
    throw fail(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      `unknown key ring source '${name}'; known sources: ${factoryNames.join(", ")}`
    );
  }
  return factory(settings, options);
}

/** The versions a configuration asks for, in a stable order. */
function configuredVersions(config = {}) {
  const versions = [];
  const push = (value) => {
    if (typeof value === "string" && value !== "" && !versions.includes(value)) versions.push(value);
  };
  push(config.activeVersion);
  push(config.legacyVersion);
  if (config.keys && typeof config.keys === "object" && !Array.isArray(config.keys)) {
    for (const version of Object.keys(config.keys)) push(version);
  }
  return versions;
}

/**
 * Resolve the key-ring material a configuration asks for.
 *
 * This is the call a deployment makes when the source is remote: the material
 * is awaited once, before the store is constructed, and handed in. For the
 * built-in sources it is a synchronous read wearing an async shirt, so a caller
 * does not need two code paths.
 */
async function resolveMasterKeyMaterial(config = {}, options = {}) {
  const source = createMasterKeySource(config, options);
  const versions = configuredVersions(config);
  try {
    const material = await source.load(versions.length > 0 ? { versions } : {});
    return { source: source.describe(), material };
  } finally {
    // A source that was only asked for material holds nothing afterwards. A
    // remote adapter that opened a connection closes it here.
    if (typeof source.shutdown === "function") await source.shutdown();
  }
}

/** The synchronous form, for the built-in sources during startup. */
function resolveMasterKeyMaterialSync(config = {}, options = {}) {
  const source = createMasterKeySource(config, options);
  if (typeof source.loadSync !== "function") {
    const facts = source.describe();
    throw fail(
      OPERATIONS_CODES.KEY_CONFIG_INVALID,
      `key source '${facts.name}' can only be read asynchronously; resolve its material before startup ` +
        "and pass it in, rather than constructing the store first"
    );
  }
  const versions = configuredVersions(config);
  return { source: source.describe(), material: source.loadSync(versions.length > 0 ? { versions } : {}) };
}

module.exports = {
  BUILT_IN_SOURCES,
  EXTERNAL_SOURCE,
  createEnvKeySource,
  createExternalKeySource,
  createFileKeySource,
  createMasterKeySource,
  configuredVersions,
  resolveMasterKeyMaterial,
  resolveMasterKeyMaterialSync
};
