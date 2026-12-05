const SUPPORTED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PARAM_SOURCES = new Set(["path", "query", "body"]);
// Names that would collide with Object.prototype when bound into a parameter
// dictionary. They are refused outright instead of being bound unsafely.
const RESERVED_PARAM_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function canonicalMethod(method) {
  return typeof method === "string" ? method.trim().toUpperCase() : "";
}

function isSupportedMethod(method) {
  const canonical = canonicalMethod(method);
  return SUPPORTED_METHODS.has(canonical) && method === canonical;
}

// Single parser for every published path. Both `{id}` (the syntax the HTTP
// matcher always supported) and `:id` are accepted, so conflict detection and
// request matching can never disagree about the same route.
function parseRoutePath(apiPath) {
  if (typeof apiPath !== "string" || !apiPath.startsWith("/")) {
    return { valid: false, reason: "path must start with '/'" };
  }
  const rawSegments = apiPath.split("/").filter((segment) => segment !== "");
  const seenParams = new Set();
  const segments = [];
  for (const segment of rawSegments) {
    let name = null;
    if (segment.startsWith(":")) {
      name = segment.slice(1);
    } else if (segment.startsWith("{") || segment.endsWith("}")) {
      const match = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(segment);
      if (!match) {
        return { valid: false, reason: `invalid path parameter '${segment}'` };
      }
      name = match[1];
    } else if (segment.includes("{") || segment.includes("}") || segment.includes(":")) {
      return { valid: false, reason: `invalid path segment '${segment}'` };
    }

    if (name !== null) {
      if (!PARAM_NAME.test(name)) {
        return { valid: false, reason: `invalid path parameter '${segment}'` };
      }
      if (RESERVED_PARAM_NAMES.has(name)) {
        return { valid: false, reason: `reserved path parameter '${name}'` };
      }
      if (seenParams.has(name)) {
        return { valid: false, reason: `duplicate path parameter '${name}'` };
      }
      seenParams.add(name);
      segments.push({ type: "param", name });
    } else {
      segments.push({ type: "static", value: segment });
    }
  }
  return { valid: true, segments, paramNames: Array.from(seenParams) };
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MAX_ROUTE_CACHE = 1024;
const compileRouteCache = new Map();
const specificityCache = new Map();

function compileRoute(apiPath) {
  if (typeof apiPath === "string" && compileRouteCache.has(apiPath)) {
    const hit = compileRouteCache.get(apiPath);
    compileRouteCache.delete(apiPath);
    compileRouteCache.set(apiPath, hit);
    return hit;
  }
  const parsed = parseRoutePath(apiPath);
  const compiled = !parsed.valid
    ? null
    : {
        regex: new RegExp(
          "^/" +
            parsed.segments
              .map((segment) => (segment.type === "param" ? "([^/]+)" : escapeRegex(segment.value)))
              .join("/") +
            "$"
        ),
        paramNames: parsed.paramNames
      };
  if (typeof apiPath === "string") {
    if (compileRouteCache.size >= MAX_ROUTE_CACHE) {
      const oldest = compileRouteCache.keys().next().value;
      if (oldest !== undefined) compileRouteCache.delete(oldest);
    }
    compileRouteCache.set(apiPath, compiled);
  }
  return compiled;
}

// Matches a real request path and decodes captured parameters. Invalid percent
// escapes and encoded slashes are reported so callers can reject the request
// instead of binding a value that changes the route shape.
function matchRoute(apiPath, pathname) {
  const compiled = compileRoute(apiPath);
  if (!compiled) return { matched: false, invalidRoute: true };
  const match = pathname.match(compiled.regex);
  if (!match) return { matched: false };
  // Plain object with own data properties only. Reserved names are rejected
  // above, and defineProperty keeps every captured value off the prototype.
  const params = {};
  for (let index = 0; index < compiled.paramNames.length; index++) {
    let value;
    try {
      value = decodeURIComponent(match[index + 1]);
    } catch {
      return { matched: false, invalidEncoding: true };
    }
    if (value.includes("\0") || value.includes("/") || value.includes("\\")) {
      return { matched: false, invalidParam: true };
    }
    Object.defineProperty(params, compiled.paramNames[index], {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return { matched: true, params };
}

// Two published routes conflict when they share the canonical method and can
// match the same request path. Static/param overlap counts as a conflict so a
// publication never depends on the order APIs were stored in.
function routesConflict(a, b) {
  if (canonicalMethod(a?.method) !== canonicalMethod(b?.method)) return false;
  const left = parseRoutePath(a?.path);
  const right = parseRoutePath(b?.path);
  if (!left.valid || !right.valid) return false;
  if (left.segments.length !== right.segments.length) return false;
  for (let i = 0; i < left.segments.length; i++) {
    const x = left.segments[i];
    const y = right.segments[i];
    if (x.type === "static" && y.type === "static" && x.value !== y.value) return false;
  }
  return true;
}

// Higher score = more specific match. Static segments beat parameters, so the
// runtime never relies on list order to pick a winner.
function routeSpecificity(apiPath) {
  if (typeof apiPath === "string" && specificityCache.has(apiPath)) {
    return specificityCache.get(apiPath);
  }
  const parsed = parseRoutePath(apiPath);
  const score = !parsed.valid ? 0 : parsed.segments.filter((s) => s.type === "static").length * 1000 + parsed.segments.length;
  if (typeof apiPath === "string") {
    if (specificityCache.size >= MAX_ROUTE_CACHE) {
      const oldest = specificityCache.keys().next().value;
      if (oldest !== undefined) specificityCache.delete(oldest);
    }
    specificityCache.set(apiPath, score);
  }
  return score;
}

module.exports = {
  SUPPORTED_METHODS,
  PARAM_SOURCES,
  canonicalMethod,
  isSupportedMethod,
  parseRoutePath,
  compileRoute,
  matchRoute,
  routesConflict,
  routeSpecificity
};
