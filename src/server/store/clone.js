function deepClone(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(deepClone);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Map) {
    const map = new Map();
    for (const [key, item] of value) map.set(key, deepClone(item));
    return map;
  }
  if (value instanceof Set) {
    const set = new Set();
    for (const item of value) set.add(deepClone(item));
    return set;
  }
  const clone = {};
  for (const key of Object.keys(value)) {
    // Plain assignment would trigger the Object.prototype `__proto__` setter
    // for a JSON-parsed `__proto__` key, changing the prototype and dropping
    // the field. defineProperty keeps every own key as an own data property.
    Object.defineProperty(clone, key, {
      value: deepClone(value[key]),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return clone;
}

// Methods that accept caller-owned input and persist it. Their arguments must be
// snapshotted before queueing, otherwise the caller can mutate nested objects
// while the write is still waiting for its turn.
const WRITE_METHODS = new Set(["create", "update", "upsert", "delete", "revoke", "purgeOlderThan"]);

function snapshotWriteArgs(methodName, args) {
  if (!WRITE_METHODS.has(methodName)) return args;
  return args.map(deepClone);
}

module.exports = { deepClone, WRITE_METHODS, snapshotWriteArgs };
