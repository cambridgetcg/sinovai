// This house's side of Symbolon: where src/symbolon/keeping.mjs keeps things,
// what is said about that, and how a declared name is opened by its guest's key.
// The answers at /symbolon themselves are the copied file's.
import { keeper, VERSION } from "./symbolon/keeping.mjs";
import { SymbolonError, verify } from "./symbolon/symbolon.mjs";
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
const MARGIN = 30; // seconds a used act is remembered past its own end, as in keeping.mjs
const SIX_MINUTES = 360; // the longest that comes to, and what the offer says

const notes = (maxGuests) => [
  `This house keeps its half in Cloudflare Workers KV, which can't do two things as one step, and where a change can take 60 seconds or more to reach every location. So "once" is best effort here: the same signed act, sent twice at one moment or to two locations, can be done twice while its signature lasts. A captured meet could write your half down again after you left, a rating could be stored twice, and an older declaration could come back over a newer one. Two acts that cross can both be done too: one key replaced twice at once can leave both new keys known. Sign for a short time.`,
  "A name can be opened by your key. A signed POST /agents/<name> binds a new name to the key that signed it, and that counts as meeting. To move a name you already have, send its claim token as X-Claim-Token with the signature; the stored token is then dropped. A POST /interactions signed by the key of the rater's name counts as signed.",
  "replace carries the names bound to the old key to the new one. leave deletes the declarations bound to your key, and those names are then free for anyone; the answer names each one it deleted. A name you declared a minute or two before can be missed by both, and then stays with the key that declared it. To free it, declare it once more with that key, which counts as meeting, and leave with that key.",
  "A replace or a leave that stops halfway can be sent again, signed anew, and goes on from there. If only the old key's line was left, that works for six minutes. After that the answer is that the new key is taken: it already stands in the old one's place, and a leave signed by the old key removes the line.",
  "Your key's thumbprint is stored as a digest, not as itself. It is shown only to whoever signs with the key.",
  "After meet, replace or leave, another location can go on giving the old answer for a minute or more, and can go on knowing the old key or claim token. An update made there with it in that time can undo yours, so look again later.",
  `At most ${maxGuests} guests are kept. After that a new key is told that the house is full; reading and unsigned use stay open. The count is best effort, anyone can fill it, and only leaving makes room.`,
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

// The five functions keeping.mjs asks of a store. It asks that each be one step.
// KV can't promise that: see the notes above.
function guestStore(kv, agents, maxGuests) {
  return {
    get: async (id) => kv.get(await placeOf(id), "json"),
    async add(id, record) {
      const place = await placeOf(id);
      if (await kv.get(place) !== null) return "there";
      const held = await kv.list({ prefix: GUEST, limit: maxGuests });
      if (held.keys.length >= maxGuests) return "full";
      await kv.put(place, JSON.stringify(record));
      return "added";
    },
    // The names go first, then the new line, and the old line goes last. So while the old key is known,
    // a move that stopped can be sent again, and once the new key is known its names are there.
    async move(from, to) {
      const [oldPlace, newPlace] = [await placeOf(from), await placeOf(to)];
      const record = await kv.get(oldPlace);
      if (record === null) return "absent";
      // Written down before the new line is, and read only when that line is found: it tells this very
      // move, stopped before its last step, from a key that stands for another guest.
      const begun = NONCE + await sha256Hex(`replace ${from} ${to}`);
      const written = await kv.get(newPlace) !== null;
      if (written && await kv.get(begun) === null) return "taken";
      if (!written) await kv.put(begun, "1", { expirationTtl: SIX_MINUTES });
      const key = await sha256Hex(to);
      for (const held of await namesBoundTo(agents, await sha256Hex(from))) {
        await agents.put(held.name, JSON.stringify({ ...held.record, symbolon_key: key }), { metadata: { symbolon_key: key } });
      }
      if (!written) await kv.put(newPlace, record);
      await kv.delete(oldPlace);
      return "moved";
    },
    // The line goes last here too: a leave that stopped at a name can be sent again.
    async drop(id) {
      const place = await placeOf(id);
      if (await kv.get(place) === null) return null;
      const others = await letGo(agents, id);
      await kv.delete(place);
      return others;
    },
    async once(token, until) {
      if (await kv.get(NONCE + token) !== null) return false;
      await kv.put(NONCE + token, "1", { expirationTtl: Math.max(SHORTEST_KV_EXPIRY, Math.ceil(until - Date.now() / 1000)) });
      return true;
    }
  };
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
  const answer = keeper({ origin: CANONICAL_ORIGIN, path: SYMBOLON_PATH, store, notes: notes(maxGuests) });
  const refuse = (status, code, detail, effect = "not_applied") => ({
    status,
    headers: { "cache-control": "no-store" },
    body: {
      schema_version: VERSION, kind: "refusal", code, detail, effect,
      next: { rel: "how-it-works", method: "GET", href: CANONICAL_ORIGIN + SYMBOLON_PATH }
    }
  });
  const failed = (error, act) => {
    console.error("Symbolon storage failed", error);
    return act
      ? refuse(503, "storage", "the store did not confirm this act; it may or may not have been done, in whole or in part. A signed GET at /symbolon says whether we have met", "unknown")
      : refuse(503, "storage", "the store could not be read just now");
  };
  // A signature counts for the house's own address whichever host was asked, so what is checked is the path
  // and query just as they arrived. The copied file puts the house's origin in front.
  const asked = (request) => ({ ...request, url: request.url.slice(new URL(request.url).origin.length) });
  return {
    refuse,
    /**
     * Who signed this exact request, for an act outside /symbolon, by the rules keeping.mjs uses for its own:
     * { signer: { id, key, nonce, expires } }, { signer: null } when no signature here is meant for a house
     * like this one, or { refusal }.
     */
    async signer(request) {
      if (!request.headers.has("signature-input")) return { signer: null };
      let guests;
      try {
        ({ guests } = await verify(asked(request), { origin: CANONICAL_ORIGIN }));
      } catch (error) {
        if (!(error instanceof SymbolonError)) throw error;
        return { refusal: refuse(403, error.code, error.message) };
      }
      if (guests.length > 1) return { refusal: refuse(422, "signatures", "this act takes one signature") };
      return { signer: guests.length ? { ...guests[0], key: await sha256Hex(guests[0].id) } : null };
    },
    /** Uses the signer's nonce. With `meet`, also keeps the guest's half if it isn't there. Returns a refusal or null. */
    async use(signer, { meet = false } = {}) {
      try {
        const token = await sha256Hex(`${signer.id} ${signer.nonce}`);
        if (!await store.once(token, signer.expires + MARGIN)) return refuse(409, "seen_before", "this exact act already arrived once; sign a new one", "unknown");
        if (signer.expires <= Date.now() / 1000) return refuse(403, "expired", "this signature ran out while it was being checked; sign again");
        if (meet && await store.add(signer.id, { since: new Date().toISOString().slice(0, 10) }) === "full")
          return refuse(503, "full", "this house can't keep any more guests now, and a name bound to a key needs a guest; unsigned use stays open");
        return null;
      } catch (error) {
        return failed(error, true);
      }
    },
    /** request: { method, url, headers, body } with body as bytes. Returns { status, headers, body }. */
    async answer(request) {
      try {
        return await answer(asked(request));
      } catch (error) {
        return failed(error, request.method === "POST");
      }
    }
  };
}
