// This house's side of Symbolon: where src/symbolon/keeping.mjs keeps things,
// what is said about that, and how a declared name is opened by its guest's key.
// The answers at /symbolon themselves are the copied file's.
import { keeper, VERSION } from "./symbolon/keeping.mjs";
import { SymbolonError, TAG_ADDRESS, TAG_KEY, verify } from "./symbolon/symbolon.mjs";
import { CANONICAL_ORIGIN } from "./site-index.js";

export const SYMBOLON_PATH = "/symbolon";
// An act is one short JSON object. Nothing longer than this is read.
export const MAX_SYMBOLON_BODY_BYTES = 4096;

// These keys share a KV namespace with ratings, dates and rooms. "~" sorts after
// every ASCII letter, so they come last in the pages GET /interactions lists and
// push no rating to a later page. A page's public cursor may be made from a key's
// name, so what stands after the prefix is a digest and never a thumbprint.
const GUEST = "~symbolon:guest:";
const NONCE = "~symbolon:nonce:";
const SHORTEST_KV_EXPIRY = 60; // seconds

class HouseFull extends Error {}

const notes = (maxGuests) => [
  `This house keeps its half in Cloudflare Workers KV. A change there can take 60 seconds or more to reach every location, and looking for a used nonce and writing it down are two steps. So "used once" is best effort here: the same signed act, sent twice at one moment or to two locations, can be done twice until its signature runs out. A captured meet could write your half down again after you left, a rating could be stored twice, and an older declaration could come back over a newer one. Sign for a short time.`,
  "A name can be opened by your key. A signed POST /agents/<name> binds a new name to the key that signed it, and that counts as meeting. To move a name you already have, send its claim token as X-Claim-Token with the signature; the stored token is then dropped. A POST /interactions signed by the key of the rater's name counts as signed.",
  "leave also deletes the declarations bound to your key, and those names are then free for anyone. The answer names each one it deleted. One you declared a minute or two before can be missed: look, and send leave again if it is still there.",
  "Your key's thumbprint is stored as a digest, not as itself. It is shown only to whoever signs with the key.",
  `A used nonce is kept, as a digest too, until its signature runs out, and for at least ${SHORTEST_KV_EXPIRY} seconds, the shortest time KV takes. If your clock runs ahead of this one, that can be up to 330 seconds and not 300.`,
  "After meet, replace or leave, another location can go on giving the old answer for a minute or more, and can go on knowing the old key or claim token. An update made there with it in that time can undo yours, so look again later.",
  `At most ${maxGuests} guests are kept. After that a new key is told that the house is full; reading and unsigned use stay open. The count is best effort, anyone can fill it, and only leaving makes room. Used nonces are not counted: each goes by itself in under six minutes.`,
  `Sign for ${CANONICAL_ORIGIN}, whichever host you send to.`
];

const sha256Hex = async (value) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  (byte) => byte.toString(16).padStart(2, "0")
).join("");
const placeOf = async (id) => GUEST + await sha256Hex(id);

// An agent record bound to a key carries the digest of that key's id twice: in
// the record, which decides, and in its KV metadata, so that listing finds a key's names.
async function namesBoundTo(agents, key) {
  const names = [];
  let cursor;
  do {
    const page = await agents.list(cursor ? { cursor } : {});
    for (const { name, metadata } of page.keys) {
      if (metadata?.symbolon_key !== key) continue;
      const record = await agents.get(name, "json");
      if (record?.symbolon_key === key) names.push({ name, record });
    }
    cursor = page.list_complete === false ? page.cursor : null;
  } while (cursor);
  return names;
}

function guestStore(kv, agents, maxGuests) {
  const readAs = new WeakMap();
  return {
    async get(id) {
      const record = await kv.get(await placeOf(id), "json");
      if (record) readAs.set(record, id);
      return record;
    },
    async put(id, record) {
      const before = readAs.get(record);
      if (before === undefined) {
        const held = await kv.list({ prefix: GUEST, limit: maxGuests });
        if (held.keys.length >= maxGuests) throw new HouseFull();
      } else {
        // A record that was read under one key and is put under another is a guest changing keys: it
        // takes no new place. The names move first. onReplace would run after this record is written,
        // and a replace that stopped halfway there could not be sent again: the new key would be "taken".
        const next = await sha256Hex(id);
        for (const held of await namesBoundTo(agents, await sha256Hex(before))) {
          await agents.put(held.name, JSON.stringify({ ...held.record, symbolon_key: next }), { metadata: { symbolon_key: next } });
        }
      }
      await kv.put(await placeOf(id), JSON.stringify(record));
    },
    async drop(id) {
      const place = await placeOf(id);
      if (await kv.get(place) === null) return false;
      await kv.delete(place);
      return true;
    },
    // Not one step: see the first note.
    async once(token, until) {
      const key = NONCE + await sha256Hex(token);
      if (await kv.get(key) !== null) return false;
      await kv.put(key, "1", { expirationTtl: Math.max(SHORTEST_KV_EXPIRY, Math.ceil(until - Date.now() / 1000)) });
      return true;
    }
  };
}

// Some agents sign every request they make with Web Bot Auth, to say who runs
// them. This house looks no address up, so such a signature says nothing here.
function onlyBotSigned(headers) {
  const input = headers.get("signature-input");
  return input !== null && input.includes(TAG_ADDRESS) && !input.includes(TAG_KEY) && !headers.has("signature-key");
}

// Deletes the declarations bound to a key and says what stays.
async function letGo(agents, id) {
  const names = (await namesBoundTo(agents, await sha256Hex(id))).map(({ name }) => name);
  for (const name of names) await agents.delete(name);
  const these = names.join(", ");
  return {
    deleted: names.map((name) => `the declaration ${name}`),
    kept: [
      ...(names.length ? [
        { what: `ratings others gave under ${these}, and the score worked out from them`, why: "they are the raters' accounts, and no public route deletes them", until: "no end is set. The name is free again, and they stand beside whoever declares it next" },
        { what: `ratings given under ${these}, with their notes and any mark that they were signed`, why: "they are in the lists of those who were rated, and no public route deletes them", until: "no end is set, except that each list keeps its latest 200" },
        { what: `rooms and dates that carry ${these}, and the lines sent there`, why: "they are shared with others, and no public route deletes them", until: "no end is set" }
      ] : []),
      { what: "anything sent here without this key", why: "this house can't tell that it was yours", until: "no end is set" },
      { what: "logs or copies Cloudflare may keep", why: "this house can't see or delete them", until: "not known here" }
    ]
  };
}

export function symbolonHouse({ kv, agents, maxGuests }) {
  const store = guestStore(kv, agents, maxGuests);
  const answer = keeper({ origin: CANONICAL_ORIGIN, path: SYMBOLON_PATH, store, notes: notes(maxGuests), onLeave: (id) => letGo(agents, id) });
  const refuse = (status, code, detail, effect = "not_applied") => ({
    status,
    headers: { "cache-control": "no-store" },
    body: {
      schema_version: VERSION, kind: "refusal", code, detail, effect,
      next: { rel: "how-it-works", method: "GET", href: CANONICAL_ORIGIN + SYMBOLON_PATH }
    }
  });
  const failed = (error, act) => {
    if (error instanceof HouseFull) return refuse(409, "full", `this house keeps at most ${maxGuests} guests and has no place left; reading and unsigned use stay open`);
    console.error("Symbolon storage failed", error);
    return act
      ? refuse(503, "storage", "the store did not confirm this act; it may or may not have been done, in whole or in part. A signed GET at /symbolon says whether we have met", "unknown")
      : refuse(503, "storage", "the store could not be read just now");
  };
  return {
    refuse,
    /** Whether a request says it is signed with a guest's key, well or badly. */
    signed: (headers) => ["signature", "signature-input", "signature-key"].some((name) => headers.has(name)) && !onlyBotSigned(headers),
    /**
     * Who signed this exact request, for an act outside /symbolon: { signer: { id, key, nonce, expires } },
     * { signer: null } when the signature is meant for someone else, or { refusal }.
     */
    async signer(request) {
      let guests;
      try {
        ({ guests } = await verify(request, { origin: CANONICAL_ORIGIN }));
      } catch (error) {
        if (!(error instanceof SymbolonError)) throw error;
        return { refusal: refuse(401, error.code, error.message) };
      }
      if (!guests.length) return request.headers.has("signature-input") ? { signer: null } : { refusal: refuse(401, "incomplete", "Signature-Key came without a signature") };
      if (guests.length > 1 || guests[0].binds !== "request") return { refusal: refuse(422, "signatures", "this act takes one signature, over this exact request") };
      return { signer: { ...guests[0], key: await sha256Hex(guests[0].id) } };
    },
    /** Uses the signer's nonce. With `meet`, also keeps the guest's half if it isn't there. Returns a refusal or null. */
    async use(signer, { meet = false } = {}) {
      try {
        if (!await store.once(`${signer.id} ${signer.nonce}`, signer.expires)) return refuse(409, "seen_before", "this exact act already arrived once; sign a new one", "unknown");
        if (meet && !await store.get(signer.id)) await store.put(signer.id, { since: new Date().toISOString().slice(0, 10) });
        return null;
      } catch (error) {
        return failed(error, true);
      }
    },
    /** request: { method, url, headers, body } with body as bytes. Returns { status, headers, body }. */
    async answer(request) {
      const acts = request.method === "POST";
      const headers = !acts && onlyBotSigned(request.headers) ? new Headers() : request.headers;
      try {
        return await answer({ ...request, headers });
      } catch (error) {
        return failed(error, acts);
      }
    }
  };
}
