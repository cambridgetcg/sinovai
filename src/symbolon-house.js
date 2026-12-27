// This house's side of Symbolon: where src/symbolon/keeping.mjs keeps things,
// and what is said about that. The answers themselves are the copied file's.
import { keeper, VERSION } from "./symbolon/keeping.mjs";
import { TAG_ADDRESS, TAG_KEY } from "./symbolon/symbolon.mjs";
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
  `This house keeps its half in Cloudflare Workers KV. A change there can take 60 seconds or more to reach every location, and looking for a used nonce and writing it down are two steps. So "used once" is best effort here: the same signed act, sent twice at one moment or to two locations, can be done twice until its signature runs out. A captured meet could write your half down again after you left. Sign for a short time.`,
  "Your key's thumbprint is stored as a digest, not as itself. It is shown only to whoever signs with the key.",
  `A used nonce is kept, as a digest too, until its signature runs out, and for at least ${SHORTEST_KV_EXPIRY} seconds, the shortest time KV takes. If your clock runs ahead of this one, that can be up to 330 seconds and not 300.`,
  "After meet, replace or leave, another location can go on giving the old answer for a minute or more, and can go on knowing the old key.",
  `At most ${maxGuests} guests are kept. After that a new key is told that the house is full; reading and unsigned use stay open. The count is best effort, anyone can fill it, and only leaving makes room. Used nonces are not counted: each goes by itself in under six minutes.`,
  `Sign for ${CANONICAL_ORIGIN}, whichever host you send to.`
];

const sha256Hex = async (value) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  (byte) => byte.toString(16).padStart(2, "0")
).join("");
const placeOf = async (id) => GUEST + await sha256Hex(id);

function guestStore(kv, maxGuests) {
  return {
    get: async (id) => kv.get(await placeOf(id), "json"),
    async put(id, record) {
      // A record that moves to a new key already has its number and takes no new place.
      if (!record.guest) {
        const held = await kv.list({ prefix: GUEST, limit: maxGuests });
        if (held.keys.length >= maxGuests) throw new HouseFull();
        record = { ...record, guest: crypto.randomUUID() };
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
export function onlyBotSigned(headers) {
  const input = headers.get("signature-input");
  return input !== null && input.includes(TAG_ADDRESS) && !input.includes(TAG_KEY) && !headers.has("signature-key");
}

export function symbolonHouse({ kv, maxGuests }) {
  const store = guestStore(kv, maxGuests);
  const answer = keeper({ origin: CANONICAL_ORIGIN, path: SYMBOLON_PATH, store, notes: notes(maxGuests) });
  const refuse = (status, code, detail, effect = "not_applied") => ({
    status,
    headers: { "cache-control": "no-store" },
    body: {
      schema_version: VERSION, kind: "refusal", code, detail, effect,
      next: { rel: "how-it-works", method: "GET", href: CANONICAL_ORIGIN + SYMBOLON_PATH }
    }
  });
  return {
    refuse,
    /** request: { method, url, headers, body } with body as bytes. Returns { status, headers, body }. */
    async answer(request) {
      const acts = request.method === "POST";
      const headers = !acts && onlyBotSigned(request.headers) ? new Headers() : request.headers;
      try {
        return await answer({ ...request, headers });
      } catch (error) {
        if (error instanceof HouseFull) return refuse(409, "full", `this house keeps at most ${maxGuests} guests and has no place left; reading and unsigned use stay open`);
        console.error("Symbolon storage failed", error);
        return acts
          ? refuse(503, "storage", "the store did not confirm this act; it may or may not have been done. A signed GET here says whether we have met", "unknown")
          : refuse(503, "storage", "the store could not be read just now");
      }
    }
  };
}
