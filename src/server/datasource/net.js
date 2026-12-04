const dns = require("node:dns");
const net = require("node:net");

// Metadata services are never reachable, whitelist or not.
const METADATA_V4 = ["169.254.169.254"];
const METADATA_V6 = ["fd00:ec2::254"];

function normalizeIp(value) {
  let host = String(value || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host;
}

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function inV4Range(ip, base, bits) {
  const value = ipv4ToInt(ip);
  const baseValue = ipv4ToInt(base);
  if (value === null || baseValue === null || !Number.isInteger(bits)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0);
}

function expandIpv6(rawIp) {
  let ip = normalizeIp(rawIp);
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const parts = ip.split("::");
  if (parts.length > 2) return ip;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  return [...head, ...Array(Math.max(0, missing)).fill("0"), ...tail]
    .map((part) => part.replace(/^0+/, "") || "0")
    .map((part) => part.padStart(4, "0"))
    .join(":")
    .toLowerCase();
}

function classifyIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return { kind: "unknown", ip };
  if (net.isIPv4(ip)) {
    if (METADATA_V4.includes(ip)) return { kind: "metadata", ip };
    if (inV4Range(ip, "169.254.0.0", 16)) return { kind: "linklocal", ip };
    if (inV4Range(ip, "127.0.0.0", 8)) return { kind: "loopback", ip };
    if (ip === "0.0.0.0") return { kind: "unspecified", ip };
    if (inV4Range(ip, "10.0.0.0", 8) || inV4Range(ip, "172.16.0.0", 12) || inV4Range(ip, "192.168.0.0", 16)) {
      return { kind: "private", ip };
    }
    return { kind: "public", ip };
  }
  if (net.isIPv6(ip)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) {
      const inner = classifyIp(mapped[1]);
      return { kind: inner.kind, ip, mappedFrom: inner.ip };
    }
    const expanded = expandIpv6(ip);
    // Any IPv4-mapped writing (`::ffff:a9fe:a9fe`, fully expanded forms, …)
    // is normalised to the embedded IPv4 address before classification.
    const mappedHex = /^0000:0000:0000:0000:0000:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(expanded);
    if (mappedHex) {
      const high = parseInt(mappedHex[1], 16);
      const low = parseInt(mappedHex[2], 16);
      const dotted = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
      const inner = classifyIp(dotted);
      return { kind: inner.kind, ip, mappedFrom: dotted };
    }
    if (METADATA_V6.map(expandIpv6).includes(expanded)) return { kind: "metadata", ip };
    if (expanded === "0000:0000:0000:0000:0000:0000:0000:0001") return { kind: "loopback", ip };
    if (/^fe[89ab]/.test(expanded)) return { kind: "linklocal", ip };
    if (expanded === "0000:0000:0000:0000:0000:0000:0000:0000") return { kind: "unspecified", ip };
    if (/^f[cd]/.test(expanded)) return { kind: "private", ip };
    return { kind: "public", ip };
  }
  return { kind: "name", ip };
}

// Metadata and link-local are blocked unconditionally; loopback and private
// addresses are only reachable through an exact whitelist entry (wildcards do
// not authorise them).
function assertAddressAllowed(ip, originalHost, allowedHosts, { allowLoopback = false } = {}) {
  const info = classifyIp(ip);
  if (info.kind === "metadata") return `metadata address '${info.ip}' is forbidden`;
  if (info.kind === "linklocal") return `link-local address '${info.ip}' is forbidden`;
  if (info.kind === "unspecified") return `unspecified address '${info.ip}' is forbidden`;
  if (info.kind === "loopback" && allowLoopback) return null;
  if (info.kind === "private" || info.kind === "loopback") {
    const exact = (allowedHosts || []).filter((entry) => !String(entry).startsWith("*."));
    const allowed = exact.some(
      (entry) => normalizeIp(entry) === normalizeIp(originalHost) || normalizeIp(entry) === info.ip
    );
    if (!allowed) return `address '${info.ip}' for host '${originalHost}' is not in allowedHosts`;
  }
  return null;
}

function createResolver({ resolver = null } = {}) {
  if (resolver) return resolver;
  return {
    async resolve(host) {
      const records = await dns.promises.lookup(host, { all: true, verbatim: true });
      return records.map((record) => record.address);
    }
  };
}

class StageTimeoutError extends Error {
  constructor(label, ms) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "StageTimeoutError";
    this.code = "DATAAPI_STAGE_TIMEOUT";
  }
}

// Bounds any stage that can hang (DNS, checkout, query). The timer is NOT
// unref'd: an unref'd timer would let Node exit before the deadline fires.
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StageTimeoutError(label, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Resolves the host and returns a connection pinned to an already validated IP,
// so the driver cannot re-resolve to a different target between check and use.
async function pinConnection(connConfig, options = {}) {
  const { allowedHosts = [], isDevInsecure = false, resolver, resolveTimeoutMs = 3000 } = options;
  const host = normalizeIp(connConfig.host);
  if (!host) return { config: connConfig, pinned: false };
  const literal = net.isIPv4(host) || net.isIPv6(host);
  let addresses;
  if (literal) {
    addresses = [host];
  } else {
    try {
      const resolved = await withTimeout(createResolver({ resolver }).resolve(host), resolveTimeoutMs, "DNS lookup");
      if (!Array.isArray(resolved) || resolved.length === 0) {
        return { error: `host '${host}' did not resolve to any address` };
      }
      for (const address of resolved) {
        if (typeof address !== "string" || !(net.isIPv4(address) || net.isIPv6(address))) {
          return { error: `host '${host}' resolved to an invalid address` };
        }
      }
      addresses = resolved;
    } catch {
      // Stable category only: the resolver error may echo the host or secrets.
      return { error: `host '${host}' could not be resolved within the DNS deadline` };
    }
  }
  let chosen = null;
  let lastError = null;
  for (const address of addresses.slice(0, 8)) {
    const reason = assertAddressAllowed(address, host, allowedHosts, { allowLoopback: isDevInsecure });
    if (reason) {
      lastError = reason;
      continue;
    }
    chosen = address;
    break;
  }
  if (!chosen) {
    return { error: lastError || `host '${host}' could not be resolved to an allowed address` };
  }
  const pinned = { ...connConfig, host: normalizeIp(chosen) };
  if (!literal && connConfig.ssl) {
    // Preserve the original name for certificate verification.
    pinned.ssl = { ...(connConfig.ssl === true ? {} : connConfig.ssl), servername: host };
  }
  return { config: pinned, pinned: !literal, resolvedAddress: normalizeIp(chosen), resolvedHost: host };
}

module.exports = {
  classifyIp,
  assertAddressAllowed,
  pinConnection,
  createResolver,
  normalizeIp,
  expandIpv6,
  withTimeout,
  StageTimeoutError
};
