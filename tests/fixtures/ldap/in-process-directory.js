"use strict";

// An in-process LDAPS directory that serves the fixture in this directory
// (tests/fixtures/ldap/openldap-directory.js) with a real LDAP server
// implementation and a real X.509 certificate.
//
// Why this exists: the real-bind suite needs a directory, and the authoring
// environment has no container engine. Before this module the suite could only
// fail loudly. It now runs by default against this directory, and against the
// OpenLDAP container whenever DATAAPI_TEST_LDAP_* are set — the same suite, the
// same client, the same provider. The two runs are NOT equivalent and the
// documentation says so: this server is a protocol implementation, not
// OpenLDAP, so it exercises the provider's wire behaviour (bind refusal, search
// scope and filtering, group modification, TLS verification) but not OpenLDAP's
// own schema and ACL handling. The `openldap` CI job remains the gate for that.
//
// The server is deliberately a real one rather than a scripted client: a
// scripted client cannot refuse a wrong password, cannot answer a search
// filter, and cannot make a group modification visible to the next read.
//
// Attribute names are case-preserving on purpose. ldapjs's *object* form of
// `res.send` lowercases the entry key and then compares it against the
// request's attribute names unchanged, which silently empties every camelCase
// attribute (`employeeNumber`, `employeeType`, `displayName`). Sending an
// `SearchEntry` instance bypasses that filter, so the directory does its own
// RFC 4511 attribute selection instead — and that selection is what a real
// server does, so it is also the more faithful behaviour.

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const TOOL = path.join(__dirname, "..", "..", "..", "tools", "ldap-directory");
const PACKAGE = path.join(TOOL, "node_modules", "ldapjs-promise");
const MANIFEST = path.join(PACKAGE, "package.json");

const SCOPE_BASE = 0;
const SCOPE_ONE = 1;
const SCOPE_SUB = 2;

const RESULT_SUCCESS = 0;
const RESULT_SIZE_LIMIT_EXCEEDED = 4;
const RESULT_NO_SUCH_OBJECT = 32;
const RESULT_INVALID_CREDENTIALS = 49;
const RESULT_INSUFFICIENT_ACCESS_RIGHTS = 50;
const RESULT_NOT_ALLOWED_ON_NON_LEAF = 66;
const RESULT_ENTRY_ALREADY_EXISTS = 68;
const RESULT_UNWILLING_TO_PERFORM = 53;

// Never returned to a search client unless the request names it explicitly:
// a directory does not hand out credentials as a side effect of a profile read.
const SENSITIVE = new Set(["userpassword"]);

async function loadLdapjs() {
  if (!fs.existsSync(MANIFEST)) {
    throw new Error(
      "the in-process LDAP directory is not installed; run: node tools/ldap-directory/install.js" +
        " (pinned ldapjs-promise, isolated from the project's own dependencies)"
    );
  }
  // `ldapjs-promise` is an ES module. Loading it with dynamic import works on
  // every Node version the project's engines allow (22.0+), whereas an
  // unflagged CommonJS `require()` of ESM only exists from 22.12.
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const entry = path.join(path.dirname(MANIFEST), manifest.main || "index.js");
  return import(pathToFileURL(entry).href);
}

function key(dn) {
  return String(dn).trim().toLowerCase();
}

/** Parent DN. None of the DNs this fixture writes contains an escaped comma. */
function parentOf(dn) {
  const text = String(dn);
  const index = text.indexOf(",");
  return index === -1 ? null : text.slice(index + 1).trim();
}

function isDescendant(candidate, base) {
  const child = key(candidate);
  const root = key(base);
  return child === root || child.endsWith("," + root);
}

/**
 * The directory's state. Attributes are stored as
 * `{ [lowercaseName]: { name, values: string[] } }` so that a read preserves
 * the casing the entry was written with while a lookup stays case-insensitive,
 * which is what RFC 4512 §2.5 requires of attribute descriptions.
 */
function createStore() {
  const entries = new Map();

  function put(dn, attributes) {
    const stored = {};
    for (const [name, value] of Object.entries(attributes || {})) {
      const values = (Array.isArray(value) ? value : [value]).map((item) => String(item));
      stored[name.toLowerCase()] = { name, values };
    }
    entries.set(key(dn), { dn: String(dn), attributes: stored });
  }

  return {
    get(dn) {
      return entries.get(key(dn)) || null;
    },
    has(dn) {
      return entries.has(key(dn));
    },
    put,
    remove(dn) {
      entries.delete(key(dn));
    },
    children(dn) {
      return [...entries.values()].filter((entry) => key(parentOf(entry.dn)) === key(dn));
    },
    /** Entries in scope, in a stable order so a test failure is reproducible. */
    inScope(base, scope) {
      return [...entries.values()]
        .filter((entry) => {
          if (scope === SCOPE_BASE) return key(entry.dn) === key(base);
          if (scope === SCOPE_ONE) return key(parentOf(entry.dn)) === key(base);
          return isDescendant(entry.dn, base);
        })
        .sort((left, right) => (key(left.dn) < key(right.dn) ? -1 : key(left.dn) > key(right.dn) ? 1 : 0));
    }
  };
}

/**
 * Selects the attributes a search response carries, the way a server does:
 * `*` (or an empty request) means every user attribute, an explicit name
 * selects it case-insensitively, and `1.1` selects none. Sensitive attributes
 * are only returned when the request names them.
 */
function selectAttributes(entry, requested) {
  const wanted = Array.isArray(requested) ? requested : [];
  const names = wanted.map((name) => String(name).toLowerCase());
  const everything = names.length === 0 || names.includes("*");
  // RFC 4511 4.5.1.8: `1.1` selects no attributes only when it is the sole
  // selector; beside a named attribute it is ignored.
  const none = names.length === 1 && names[0] === "1.1";
  if (none) return [];
  const selected = [];
  for (const [lower, attribute] of Object.entries(entry.attributes)) {
    if (SENSITIVE.has(lower) && !names.includes(lower)) continue;
    if (everything || names.includes(lower)) selected.push(attribute);
  }
  return selected;
}

/**
 * The object a filter is evaluated against: lowercased names, and arrays for
 * every value so a single-valued attribute behaves like a multi-valued one.
 */
function filterTarget(entry) {
  const target = {};
  for (const [lower, attribute] of Object.entries(entry.attributes)) {
    target[lower] = [...attribute.values];
  }
  return target;
}

/**
 * The DN a connection successfully bound as, or "" while it is anonymous.
 * ldapjs seeds every connection with cn=anonymous and resets it on unbind,
 * so anything else is a completed simple bind.
 */
function boundDn(res) {
  const ldap = res && res.connection && res.connection.ldap;
  const dn = ldap && ldap.bindDN;
  const text = dn ? String(dn).trim() : "";
  return text.toLowerCase() === "cn=anonymous" ? "" : text;
}

/**
 * Directory operations require an authenticated connection, the way an
 * OpenLDAP deployment with real ACLs does. Without this the service-account
 * bind is not a precondition: a regression that dropped the bind would still
 * pass every assertion in the real-bind suite.
 */
function requireBound(res) {
  if (boundDn(res)) return true;
  res.status = RESULT_INSUFFICIENT_ACCESS_RIGHTS;
  res.end();
  return false;
}

// ldapjs lowercases every attribute type in an AddRequest before the handler
// sees it (`add-request.js`: `attribute.type = attribute.type.toLowerCase()`),
// so the casing a client wrote is not recoverable from the request. A real
// directory keeps the schema's spelling and returns that, and the provider
// relies on the name it configured being the name that comes back. The
// directory therefore restores the canonical spelling for the attributes this
// fixture uses; an unknown attribute keeps the lowercased name, which is a
// valid attribute description and is what a case-insensitive server may return.
const CANONICAL_CASE = Object.freeze({
  objectclass: "objectClass",
  userpassword: "userPassword",
  employeenumber: "employeeNumber",
  employeetype: "employeeType",
  displayname: "displayName",
  memberof: "memberOf",
  givenname: "givenName"
});

function canonicalName(name) {
  const lower = String(name).toLowerCase();
  // Own-property lookup: `CANONICAL_CASE["constructor"]` would otherwise return
  // Object, and the caller's `type.toLowerCase()` would throw on it.
  return Object.prototype.hasOwnProperty.call(CANONICAL_CASE, lower) ? CANONICAL_CASE[lower] : String(name);
}

function applyModification(entry, change) {
  const type = canonicalName(change.modification.type);
  const lower = type.toLowerCase();
  const values = (change.modification.values || []).map((value) => String(value));
  const operation = String(change.operation);
  const current = entry.attributes[lower];
  if (operation === "delete") {
    if (!current) return true;
    const remaining = current.values.filter((value) => !values.includes(value));
    // An empty value list deletes the whole attribute, which is what
    // `Change({operation:'delete', modification:{type:'member'}})` means.
    if (values.length === 0 || remaining.length === 0) delete entry.attributes[lower];
    else entry.attributes[lower] = { name: current.name, values: remaining };
    return true;
  }
  if (operation === "replace") {
    if (values.length === 0) delete entry.attributes[lower];
    else entry.attributes[lower] = { name: current ? current.name : type, values: [...values] };
    return true;
  }
  if (operation === "add") {
    const merged = current ? [...current.values] : [];
    for (const value of values) if (!merged.includes(value)) merged.push(value);
    entry.attributes[lower] = { name: current ? current.name : type, values: merged };
    return true;
  }
  return false;
}

/**
 * Starts the directory on an ephemeral loopback port.
 *
 * @param {object} options
 * @param {string} options.baseDn        the suffix the directory is rooted at
 * @param {string} options.adminDn       the administrator's own entry
 * @param {string} options.adminPassword that entry's password
 * @param {string} options.certificate   PEM certificate (server)
 * @param {string} options.key           PEM private key
 * @returns {Promise<{url: string, close: Function}>}
 */
async function startDirectory(options) {
  const ldap = await loadLdapjs();
  const store = createStore();
  const baseDn = options.baseDn;
  const adminDn = options.adminDn;
  const adminPassword = options.adminPassword;

  // The suffix entry itself has to exist: a search rooted at a DN that is not
  // in the directory is NoSuchObject in a real server, and the suite's reset
  // searches this subtree before it writes anything.
  store.put(baseDn, { objectClass: ["top", "dcObject", "organization"], dc: baseDn.split(",")[0].split("=")[1], o: "DataAPI Test" });
  store.put(adminDn, {
    objectClass: ["top", "organizationalRole", "simpleSecurityObject"],
    cn: "admin",
    userPassword: adminPassword
  });

  const server = ldap.createServer({ certificate: options.certificate, key: options.key });

  // --- bind --------------------------------------------------------------
  // A non-empty DN with an empty password is an *unauthenticated bind*, which
  // real directories can be configured to accept (OpenLDAP's
  // `allow bind_anon_cred`, Active Directory by default). This directory
  // accepts it on purpose: it is the dangerous case the provider's own
  // empty-password pre-check exists to prevent, so deleting that check makes
  // the real-bind suite fail here instead of silently succeeding because the
  // directory refused on the provider's behalf. A truly anonymous bind
  // (empty DN and password) is accepted for the same reason.
  server.bind(baseDn, (req, res, next) => {
    const dn = req.dn.toString();
    const credentials = req.credentials;
    if (typeof credentials !== "string") {
      res.status = RESULT_INVALID_CREDENTIALS;
      res.end();
      return next();
    }
    if (credentials === "") {
      res.end();
      return next();
    }
    const entry = store.get(dn);
    const stored = entry && entry.attributes.userpassword;
    if (!stored || !stored.values.includes(credentials)) {
      res.status = RESULT_INVALID_CREDENTIALS;
      res.end();
      return next();
    }
    res.end();
    return next();
  });

  // --- add ---------------------------------------------------------------
  server.add(baseDn, (req, res, next) => {
    if (!requireBound(res)) return next();
    const dn = req.dn.toString();
    if (store.has(dn)) {
      res.status = RESULT_ENTRY_ALREADY_EXISTS;
      res.end();
      return next();
    }
    const parent = parentOf(dn);
    if (parent === null || !store.has(parent)) {
      res.status = RESULT_NO_SUCH_OBJECT;
      res.end();
      return next();
    }
    const attributes = {};
    for (const attribute of req.attributes) {
      attributes[canonicalName(attribute.type)] = attribute.values;
    }
    store.put(dn, attributes);
    res.end();
    return next();
  });

  // --- delete ------------------------------------------------------------
  server.del(baseDn, (req, res, next) => {
    if (!requireBound(res)) return next();
    const dn = req.dn.toString();
    if (!store.has(dn)) {
      res.status = RESULT_NO_SUCH_OBJECT;
      res.end();
      return next();
    }
    if (store.children(dn).length > 0) {
      res.status = RESULT_NOT_ALLOWED_ON_NON_LEAF;
      res.end();
      return next();
    }
    store.remove(dn);
    res.end();
    return next();
  });

  // --- modify ------------------------------------------------------------
  server.modify(baseDn, (req, res, next) => {
    if (!requireBound(res)) return next();
    const entry = store.get(req.dn.toString());
    if (!entry) {
      res.status = RESULT_NO_SUCH_OBJECT;
      res.end();
      return next();
    }
    for (const change of req.changes) {
      if (!applyModification(entry, change)) {
        res.status = RESULT_UNWILLING_TO_PERFORM;
        res.end();
        return next();
      }
    }
    res.end();
    return next();
  });

  // --- search ------------------------------------------------------------
  server.search(baseDn, (req, res, next) => {
    if (!requireBound(res)) return next();
    const base = req.dn.toString();
    const scope = req.scope;
    if (!store.has(base)) {
      res.status = RESULT_NO_SUCH_OBJECT;
      res.end();
      return next();
    }
    // A client-requested size limit is enforced the way RFC 4511 describes:
    // send at most sizeLimit entries, then a SizeLimitExceeded result. ldapts
    // suppresses that status when the request itself set the limit, which is
    // exactly the path the provider relies on to detect ambiguity.
    const limit = Number.isInteger(req.sizeLimit) && req.sizeLimit > 0 ? req.sizeLimit : Infinity;
    let sent = 0;
    for (const entry of store.inScope(base, scope)) {
      // `matches(obj, false)` compares attribute names case-insensitively, as
      // the directory's schema does; the default would make `(uid=…)` miss an
      // entry written with `UID`.
      if (!req.filter.matches(filterTarget(entry), false)) continue;
      if (sent === limit) {
        res.status = RESULT_SIZE_LIMIT_EXCEEDED;
        res.end();
        return next();
      }
      const attributes = selectAttributes(entry, req.attributes);
      const message = new ldap.SearchEntry({
        objectName: entry.dn,
        attributes: attributes.map((attribute) => new ldap.Attribute({ type: attribute.name, values: [...attribute.values] }))
      });
      message.messageId = req.messageId;
      res.send(message);
      sent += 1;
    }
    res.end();
    return next();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  return {
    url: `ldaps://localhost:${address.port}`,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

// Only the entry point is exported: the helpers are this file's own business,
// and a test that reached into them would assert on the fake instead of on the
// provider's behaviour against a server.
module.exports = { startDirectory };
