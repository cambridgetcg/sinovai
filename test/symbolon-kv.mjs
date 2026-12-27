// A KV stand-in for the Symbolon tests: strings in, strings out, list pages with
// metadata, and an expiry that is refused under 60 seconds, as Cloudflare documents.
// It is immediately consistent, which the real store is not. Its cursor is the last
// key's name in the open: the real one is opaque, and nothing should lean on that.
export function makeKv(initial = {}) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, { value: JSON.stringify(value) }]));
  const writes = [];
  const live = (key) => {
    const entry = entries.get(key);
    if (entry?.expires <= Date.now()) { entries.delete(key); return undefined; }
    return entry;
  };
  const read = (key, type) => {
    const entry = live(key);
    return entry === undefined ? null : type === "json" ? JSON.parse(entry.value) : entry.value;
  };
  return {
    entries,
    writes,
    fail: null,
    json: (key) => read(key, "json"),
    keys: (prefix = "") => [...entries.keys()].filter((key) => key.startsWith(prefix) && live(key)).sort(),
    async get(key, type) {
      if (this.fail === "get") throw new Error("KV GET failed: 500");
      return Array.isArray(key) ? new Map(key.map((one) => [one, read(one, type)])) : read(key, type);
    },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const names = this.keys(prefix).filter((name) => !cursor || name > cursor);
      const page = names.slice(0, limit);
      const complete = names.length <= limit;
      return {
        keys: page.map((name) => ({ name, ...(entries.get(name).metadata ? { metadata: entries.get(name).metadata } : {}) })),
        list_complete: complete,
        ...(complete ? {} : { cursor: page.at(-1) })
      };
    },
    async put(key, value, options = {}) {
      if (new TextEncoder().encode(key).length > 512) throw new Error("KV PUT failed: 414 key too long");
      if (options.expirationTtl !== undefined && !(options.expirationTtl >= 60)) throw new Error("KV PUT failed: 400 invalid expiration_ttl");
      writes.push({ operation: "put", key, ...options });
      if (this.fail === "put" || this.fail === key) throw new Error("KV PUT failed: 429");
      entries.set(key, { value, metadata: options.metadata, expires: options.expirationTtl === undefined ? undefined : Date.now() + options.expirationTtl * 1000 });
    },
    async delete(key) {
      writes.push({ operation: "delete", key });
      if (this.fail === "delete") throw new Error("KV DELETE failed: 429");
      entries.delete(key);
    }
  };
}
