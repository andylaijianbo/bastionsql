"use strict";

// Bounded, accessor-safe snapshot of repository data. Every property and array
// index is read through its own descriptor, so a getter is detected and refused
// instead of being executed. Depth, node count, array length, string length,
// and total bytes are all bounded before the value is used.

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const REASON = Object.freeze({ OK: "ok", ACCESSOR: "accessor", LIMIT: "limit", SHAPE: "shape" });

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function takeSnapshot(root, limits) {
  const state = { nodes: 0, bytes: 0 };

  function walk(value, depth) {
    if (depth > limits.maxDepth) return { ok: false, reason: REASON.LIMIT };
    state.nodes += 1;
    if (state.nodes > limits.maxNodes) return { ok: false, reason: REASON.LIMIT };

    if (value === null) return { ok: true, value: null };
    const type = typeof value;
    if (type === "string") {
      state.bytes += value.length;
      if (value.length > limits.maxString || state.bytes > limits.maxBytes) {
        return { ok: false, reason: REASON.LIMIT };
      }
      return { ok: true, value };
    }
    if (type === "number") {
      return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: REASON.SHAPE };
    }
    if (type === "boolean") return { ok: true, value };
    if (type !== "object") return { ok: false, reason: REASON.SHAPE };

    if (Array.isArray(value)) {
      if (value.length > limits.maxArray) return { ok: false, reason: REASON.LIMIT };
      const out = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor) return { ok: false, reason: REASON.SHAPE };
        if (descriptor.get || descriptor.set) return { ok: false, reason: REASON.ACCESSOR };
        const child = walk(descriptor.value, depth + 1);
        if (!child.ok) return child;
        out.push(child.value);
      }
      return { ok: true, value: out };
    }

    if (!isPlainObject(value)) return { ok: false, reason: REASON.SHAPE };
    const out = {};
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) return { ok: false, reason: REASON.SHAPE };
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) return { ok: false, reason: REASON.SHAPE };
      if (descriptor.get || descriptor.set) return { ok: false, reason: REASON.ACCESSOR };
      state.bytes += key.length;
      if (state.bytes > limits.maxBytes) return { ok: false, reason: REASON.LIMIT };
      const child = walk(descriptor.value, depth + 1);
      if (!child.ok) return child;
      out[key] = child.value;
    }
    return { ok: true, value: out };
  }

  return walk(root, 0);
}

module.exports = { takeSnapshot, REASON };
