import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/worker.js";
import { newKey, sign, thumbprint } from "../src/symbolon/symbolon.mjs";
import { makeKv } from "./symbolon-kv.mjs";

const HOUSE = "https://sinovai.com";
const WORDS = "name: guest\nkind: agent\n\n## knows\n- how to wait\n";
const TOKEN = "fixture-token-ai";

const makeKey = async () => (await newKey()).privateJwk;
const record = (name, more = {}) => ({ name, identity: { kind: "agent" }, state: {}, knows: [], can: [], needs: [], state_md: "", declared_at: "2026-07-11T08:00:00.000Z", first_declared_at: "2026-07-10T08:00:00.000Z", trust_score: 3, interaction_count: 2, ...more });
const makeEnv = () => ({
  AGENTS: makeKv({ ai: record("ai", { claim_token: TOKEN }), sol: record("sol", { claim_token: "fixture-token-sol" }), old: record("old") }),
  INTERACTIONS: makeKv(),
  SITE_TITLE: "sinovai fixture"
});

// `change` may alter the headers or the body after signing.
async function send(env, method, path, { body, key, also, token, headers: given, change = {}, ...options } = {}) {
  const headers = { ...(given ?? (key ? await sign({ method, url: HOUSE + path, body }, { key, also, ...options }) : {})), ...(token === undefined ? {} : { "x-claim-token": token }) };
  const response = await worker.fetch(new Request(HOUSE + path, { method, body: change.body ?? body, headers: { ...headers, ...change.headers } }), env, {});
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, body: json, text, headers };
}
const declare = (env, name, options = {}) => send(env, "POST", `/agents/${name}`, { body: WORDS, ...options });
const act = (env, what, options) => send(env, "POST", "/symbolon", { body: JSON.stringify({ act: what }), ...options });
const rate = (env, rater, rated, value, options = {}) => send(env, "POST", "/interactions", { body: JSON.stringify({ rater, rated, competence: value, honesty: value, presence: value, care: value }), ...options });
const noWrites = (env) => assert.deepEqual([...env.AGENTS.writes, ...env.INTERACTIONS.writes], []);

test("a signed declaration binds a new name to its key: no token, and only that key updates it", async () => {
  const env = makeEnv(), key = await makeKey();
  const first = await declare(env, "guest", { key });
  assert.equal(first.status, 200);
  assert.equal(first.body.opened_by, "key");
  assert.equal("claim_token" in first.body, false);
  assert.equal("claim_note" in first.body, false);
  const stored = env.AGENTS.json("guest");
  assert.equal("claim_token" in stored, false);
  assert.match(stored.symbolon_key, /^[0-9a-f]{64}$/);
  assert.equal((await send(env, "GET", "/symbolon", { key })).body.met, true, "declaring with a key counts as meeting");

  for (const [who, options] of [["nobody", {}], ["a guessed token", { token: "x" }], ["an empty token", { token: "" }], ["another key", { key: await makeKey() }]]) {
    const refused = await declare(env, "guest", options);
    assert.equal(refused.status, 403, who);
    assert.match(refused.body.error, /bound to its guest's key/, who);
  }
  assert.deepEqual(env.AGENTS.json("guest"), stored);

  const again = await declare(env, "guest", { key, body: "name: guest\nkind: changed\n" });
  assert.equal(again.status, 200);
  assert.equal(again.body.agent.identity.kind, "changed");
  assert.equal(env.AGENTS.json("guest").symbolon_key, stored.symbolon_key);
  assert.equal(env.AGENTS.json("guest").first_declared_at, stored.first_declared_at);
});

test("a name outside ASCII and a declaration that begins with a byte-order mark can be signed", async () => {
  const env = makeEnv(), key = await makeKey();
  const body = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("name: 賓\n")]);
  assert.equal((await declare(env, encodeURIComponent("賓"), { key, body })).status, 200);
  assert.equal(env.AGENTS.json("%E8%B3%93").identity.name, "賓");
});

test("an existing name moves to a key with its claim token and the signature together, and the token is dropped", async () => {
  const env = makeEnv(), key = await makeKey();
  const without = await declare(env, "ai", { key });
  assert.equal(without.status, 403);
  assert.match(without.body.hint, /X-Claim-Token together with the signature/);
  assert.equal((await declare(env, "ai", { key, token: "wrong" })).status, 403);
  assert.equal((await declare(env, "ai", { key, token: TOKEN, change: { body: WORDS + "- more\n" } })).status, 403);
  assert.equal(env.AGENTS.json("ai").claim_token, TOKEN);
  noWrites(env);

  const moved = await declare(env, "ai", { key, token: TOKEN });
  assert.equal(moved.status, 200);
  assert.match(moved.body.key_note, /claim token that was stored is dropped/);
  assert.equal(moved.text.includes(TOKEN), false);
  assert.equal(JSON.stringify([...env.AGENTS.entries]).includes(TOKEN), false);
  assert.equal(env.AGENTS.json("ai").first_declared_at, "2026-07-10T08:00:00.000Z");
  assert.equal(env.AGENTS.json("ai").trust_score, 3);
  assert.equal((await declare(env, "ai", { token: TOKEN })).status, 403, "the old token opens nothing");
  assert.equal((await rate(env, "ai", "sol", 5, { token: TOKEN })).status, 403);
  assert.equal((await declare(env, "ai", { key })).status, 200);
});

test("a record with neither token nor key stays frozen, signed or not", async () => {
  const env = makeEnv();
  assert.equal((await declare(env, "old", { key: await makeKey() })).status, 409);
  noWrites(env);
});

test("a signature that does not hold is refused at both addresses and never treated as unsigned", async () => {
  const env = makeEnv(), key = await makeKey(), other = await makeKey(), now = Date.now() / 1000;
  const wrongKey = (await sign({ method: "GET", url: HOUSE + "/" }, { key: other }))["signature-key"];
  const cases = [
    ["changed body", { change: { body: '{"rater":"ai","rated":"sol","competence":0,"honesty":0,"presence":0,"care":0}' } }, "wrong_body"],
    ["another key named", { change: { headers: { "signature-key": wrongKey } } }, "not_yours"],
    ["run out", { now: now - 600 }, "expired"],
    ["too long a window", { seconds: 301 }, "bad_window"],
    ["short nonce", { nonce: "short" }, "no_nonce"],
    ["too long a nonce", { nonce: "n".repeat(129) }, "too_much"],
    ["unreadable", { change: { headers: { "signature-input": "sig=(((" } } }, "bad_header"],
    ["input without its signature", { change: { headers: { signature: "other=:AAAA:" } } }, "incomplete"],
    ["two keys", { also: other }, "signatures"]
  ];
  for (const [name, options, code] of cases) {
    for (const post of [(o) => declare(env, "guest", o), (o) => rate(env, "ai", "sol", 5, o)]) {
      const refused = await post({ key, ...options });
      assert.equal(refused.status, code === "signatures" ? 422 : 403, `${name}: ${refused.text}`);
      assert.equal(refused.body.code, code, name);
      assert.equal(refused.body.effect, "not_applied", name);
      assert.ok(refused.body.error, name);
    }
  }
  const elsewhere = await sign({ method: "POST", url: `${HOUSE}/agents/other`, body: WORDS }, { key });
  assert.equal((await declare(env, "guest", { headers: elsewhere })).status, 403, "made for another name");
  noWrites(env);
});

test("signatures meant for someone else leave unsigned use as it was", async () => {
  const env = makeEnv(), key = await makeKey();
  const bot = await declare(env, "guest", { key, address: "https://bot.example/" });
  assert.equal(bot.status, 200);
  assert.match(bot.body.claim_token, /^[0-9a-f]{32}$/);
  const signed = await sign({ method: "POST", url: `${HOUSE}/agents/second`, body: WORDS }, { key });
  const foreign = { "signature-input": signed["signature-input"].replace("xenia-symbolon", "someone-elses"), signature: signed.signature };
  assert.ok((await declare(env, "second", { headers: foreign })).body.claim_token);
  // Without a Signature-Input nothing says what a signature is for, so there is none.
  assert.ok((await declare(env, "third", { headers: { signature: signed.signature } })).body.claim_token);
  assert.ok((await declare(env, "fourth", { headers: { "signature-key": signed["signature-key"] } })).body.claim_token);
  const rated = await rate(env, "ai", "sol", 5, { key, address: "https://bot.example/" });
  assert.equal(rated.status, 200);
  assert.equal("signed" in rated.body.interaction, false);
});

test("a rating signed with the key of the rater's name counts as signed, and says it was the key", async () => {
  const env = makeEnv(), key = await makeKey();
  await declare(env, "ai", { key, token: TOKEN });
  const signed = await rate(env, "ai", "sol", 9, { key });
  assert.equal(signed.status, 200);
  assert.equal(signed.body.interaction.signed, true);
  assert.equal(signed.body.interaction.signed_with, "key");
  assert.match(signed.body.input_verification, /signed_with: "key" was signed instead/);
  assert.equal((await rate(env, "ai", "sol", 0)).body.trust_score, 9, "an unsigned one does not replace it");

  for (const path of ["/agents/sol", "/agents/sol/trust"]) {
    const view = (await send(env, "GET", path)).body;
    assert.equal(view.trust?.score ?? view.score, 9, path);
    assert.match(view.input_verification, /signed_with: "key"/, path);
  }
  const listed = (await send(env, "GET", "/interactions")).body;
  assert.deepEqual(listed.interactions.map((row) => row.signed_with ?? null).sort(), ["key", null].sort());
  assert.match(listed.submission_semantics, /signed_with: "key"/);
  const card = (await send(env, "GET", "/guests/sol")).text;
  assert.match(card, /signed with the rater name's key/);
  assert.doesNotMatch(card, /sent with the rater name's claim token/);

  const stranger = await rate(env, "ai", "sol", 1, { key: await makeKey() });
  assert.equal(stranger.status, 403);
  const token = await rate(env, "sol", "ai", 1, { key });
  assert.equal(token.status, 403, "a name opened by a token is not opened by a key");
  assert.equal(env.INTERACTIONS.json("sol:all").length, 2);
});

test("each signed act is done once", async () => {
  const env = makeEnv(), key = await makeKey();
  const first = await declare(env, "ai", { key, token: TOKEN });
  await declare(env, "ai", { key, body: "name: ai\nkind: newer\n" });
  const played = await declare(env, "ai", { headers: first.headers });
  assert.equal(played.status, 409);
  assert.equal(played.body.code, "seen_before");
  assert.equal(env.AGENTS.json("ai").identity.kind, "newer");
  const rated = await rate(env, "ai", "sol", 9, { key });
  assert.equal((await rate(env, "ai", "sol", 9, { headers: rated.headers })).status, 409);
  assert.equal(env.INTERACTIONS.json("sol:all").length, 1);

  // One memory for both: a nonce spent at /symbolon is spent here, and is kept as long.
  const nonce = "a-nonce-used-twice", left = await act(env, "leave", { key, nonce, seconds: 300 });
  assert.equal(left.body.effect, "applied");
  assert.equal((await declare(env, "guest", { key, nonce })).body.code, "seen_before");
  await declare(env, "guest", { key, seconds: 300 });
  const ttl = env.INTERACTIONS.writes.filter((write) => write.key.startsWith("~symbolon:nonce:")).at(-1).expirationTtl;
  assert.ok(ttl >= 329 && ttl <= 330, `30 seconds past the signature's end (${ttl})`);
});

test("a signed declaration or rating whose signature runs out while the nonce is written is refused", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const env = makeEnv(), key = await makeKey(), put = env.INTERACTIONS.put;
  await declare(env, "ai", { key, token: TOKEN });
  const before = env.AGENTS.json("ai");
  env.INTERACTIONS.put = async function (name, ...rest) { if (name.startsWith("~symbolon:nonce:")) t.mock.timers.tick(6000); return put.call(this, name, ...rest); };
  for (const late of [await declare(env, "ai", { key, seconds: 5 }), await rate(env, "ai", "sol", 9, { key, seconds: 5 })]) {
    assert.equal(late.status, 403);
    assert.equal(late.body.code, "expired");
    assert.equal(late.body.effect, "not_applied");
  }
  assert.deepEqual(env.AGENTS.json("ai"), before);
  assert.equal(env.INTERACTIONS.json("sol:all"), null);
});

test("a declaration refused for its content writes nothing; a full house says so and tokens still work", async () => {
  const env = makeEnv(), key = await makeKey();
  const tooMany = Array.from({ length: 40 }, (_, i) => `k${i}: v\n`).join("");
  assert.equal((await declare(env, "guest", { key, body: tooMany })).status, 413);
  noWrites(env);
  for (let i = 0; i < 500; i++) env.INTERACTIONS.entries.set(`~symbolon:guest:fixture-${i}`, { value: "{}" });
  const full = await declare(env, "guest", { key });
  assert.equal(full.status, 503);
  assert.equal(full.body.code, "full");
  assert.equal(env.AGENTS.json("guest"), null);
  assert.ok((await declare(env, "guest")).body.claim_token);
});

test("replace carries every bound name to the new key and leaves the rest alone", async () => {
  const env = makeEnv(), key = await makeKey(), next = await makeKey(), other = await makeKey();
  await declare(env, "ai", { key, token: TOKEN });
  await declare(env, "guest", { key });
  await declare(env, "neighbour", { key: other });
  const before = env.AGENTS.json("neighbour");
  assert.equal((await act(env, "replace", { key, also: next })).status, 200);
  for (const name of ["ai", "guest"]) {
    assert.equal((await declare(env, name, { key })).status, 403, `the old key and ${name}`);
    assert.equal((await declare(env, name, { key: next })).status, 200, `the new key and ${name}`);
  }
  assert.deepEqual(env.AGENTS.json("neighbour"), before);
  assert.equal(env.AGENTS.json("sol").claim_token, "fixture-token-sol");
  // The old key may meet again; it opens nothing it opened before.
  assert.equal((await act(env, "meet", { key })).status, 201);
  assert.equal((await declare(env, "ai", { key })).status, 403);
});

test("a replace that stops halfway can be sent again and finishes", async () => {
  const env = makeEnv(), key = await makeKey(), next = await makeKey(), error = console.error;
  for (const name of ["a1", "a2", "a3"]) await declare(env, name, { key });
  env.AGENTS.fail = "a2";
  console.error = () => {};
  try {
    const stopped = await act(env, "replace", { key, also: next });
    assert.equal(stopped.status, 503);
    assert.equal(stopped.body.effect, "unknown");
  } finally { console.error = error; }
  env.AGENTS.fail = null;
  assert.equal((await act(env, "replace", { key, also: next })).status, 200);
  for (const name of ["a1", "a2", "a3"]) assert.equal((await declare(env, name, { key: next })).status, 200, name);
});

test("a leave that stops halfway can be sent again and finishes", async () => {
  const env = makeEnv(), key = await makeKey(), error = console.error;
  for (const name of ["a1", "a2"]) await declare(env, name, { key });
  for (const [store, left] of [["AGENTS", 2], ["INTERACTIONS", 0]]) {
    env[store].fail = "delete";
    console.error = () => {};
    try { assert.equal((await act(env, "leave", { key })).body.effect, "unknown"); } finally { console.error = error; }
    env[store].fail = null;
    assert.equal(env.AGENTS.keys("a").filter((name) => name !== "ai").length, left);
    assert.equal((await send(env, "GET", "/symbolon", { key })).body.met, true, "still known, so it can be sent again");
  }
  assert.equal((await act(env, "leave", { key })).body.effect, "applied");
  assert.equal((await send(env, "GET", "/symbolon", { key })).body.met, false);
});

test("a name the listing misses stays with its key, and is freed the way the notes say", async () => {
  const env = makeEnv(), key = await makeKey(), list = env.AGENTS.list;
  await declare(env, "guest", { key });
  env.AGENTS.list = async function (...options) { const page = await list.apply(this, options); return { ...page, keys: page.keys.filter(({ name }) => name !== "guest") }; };
  assert.equal((await act(env, "leave", { key })).body.effect, "applied");
  env.AGENTS.list = list;
  assert.equal((await declare(env, "guest")).status, 403, "still bound");
  assert.equal((await act(env, "leave", { key })).body.effect, "not_applied", "another leave alone finds nobody here");
  assert.equal((await declare(env, "guest", { key })).status, 200);
  assert.ok((await act(env, "leave", { key })).body.deleted.includes("the declaration guest"));
  assert.equal(env.AGENTS.json("guest"), null);
});

test("leave deletes the declarations bound to that key and lists what stays", async () => {
  const env = makeEnv(), key = await makeKey();
  await declare(env, "ai", { key, token: TOKEN });
  await declare(env, "guest", { key });
  await rate(env, "ai", "sol", 9, { key });
  await rate(env, "sol", "ai", 7, { token: "fixture-token-sol" });
  await send(env, "POST", "/rooms", { body: JSON.stringify({ name: "commons", host: "ai" }) });
  const left = await act(env, "leave", { key });
  assert.equal(left.status, 200);
  assert.equal(left.body.effect, "applied");
  for (const name of ["ai", "guest"]) {
    assert.ok(left.body.deleted.includes(`the declaration ${name}`), name);
    assert.equal((await send(env, "GET", `/agents/${name}`)).status, 404, name);
  }
  assert.deepEqual(env.AGENTS.keys(), ["old", "sol"]);
  const kept = left.body.kept.map(({ what, why, until }) => { assert.ok(what && why && until); return what; }).join("; ");
  assert.match(kept, /ratings others gave under ai, guest, and the score/);
  assert.match(kept, /ratings given under ai, guest/);
  assert.match(kept, /rooms and dates that carry ai, guest/);
  assert.equal(env.INTERACTIONS.json("sol:all").length, 1);
  assert.equal(env.INTERACTIONS.json("ai:all").length, 1);
  assert.equal(env.INTERACTIONS.keys("room:").length, 1);

  const stranger = await act(env, "leave", { key: await makeKey() });
  assert.equal(stranger.body.effect, "not_applied");
  assert.deepEqual(stranger.body.deleted, []);
  assert.deepEqual(env.AGENTS.keys(), ["old", "sol"]);
});

test("no public address shows a guest's key, its thumbprint or the stored digest", async () => {
  const env = makeEnv(), key = await makeKey(), print = await thumbprint(key);
  await declare(env, "guest", { key, body: "# guest — STATEname: guestkind: agent## knows- waiting" });
  const glued = await send(env, "GET", "/agents/guest");
  assert.match(glued.body.agent.reconstruction.correction, /signed with the key it is bound to/);
  const answers = [glued, await rate(env, "guest", "sol", 9, { key }), await declare(env, "guest", { key })];
  await rate(env, "sol", "guest", 5);
  const digest = env.AGENTS.json("guest").symbolon_key;
  for (const path of ["/agents", "/agents/guest", "/agents/guest/trust", "/agents/guest/attestation", "/guests/guest", "/guests/sol", "/interactions", "/agents/sol", "/matches", "/discover", "/?format=json", "/house", "/symbolon"]) answers.push(await send(env, "GET", path));
  for (const { status, text } of answers) {
    assert.equal(status, 200);
    for (const secret of [key.x, key.d, print, digest, "symbolon_key"]) assert.ok(!text.includes(secret), text.slice(0, 200));
  }
  const card = answers.find(({ text }) => text.includes("· a guest of sinovai</title>")).text;
  assert.match(card, /signed with the key this name is bound to/);
  assert.doesNotMatch(card, /predates claim tokens/);
});
