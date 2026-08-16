function slugify(name) {
  return String(name ?? "")
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function allocateId({ id, name, used = [] }) {
  if (id) return id;
  const slug = slugify(name);
  const taken = new Set(used);
  if (slug && !taken.has(slug)) return slug;
  let n = 1;
  while (taken.has(`api-${n}`)) n += 1;
  return `api-${n}`;
}

module.exports = { slugify, allocateId };
