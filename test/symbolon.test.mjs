import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import worker from "../src/worker.js";
import { newKey, sign, thumbprint } from "../src/symbolon/symbolon.mjs";
import { makeKv } from "./symbolon-kv.mjs";

const HOUSE = "https://sinovai.com";
const DOOR = `${HOUSE}/symbolon`;
const GUEST = "~symbolon:guest:";
const NONCE = "~symbolon:nonce:";

const makeEnv = () => ({ AGENTS: makeKv(), INTERACTIONS: makeKv(), SITE_TITLE: "sinovai fixture" });
const makeKey = async () => (await newKey()).privateJwk;
const quietly = async (run) => { const error = console.error; console.error = () => {}; try { return await run(); } finally { console.error = error; } };
const fetchWorker = (env, url, init) => worker.fetch(new Request(url, init), env, {});

// Signs for the house's own address and sends to `to`, which is the same unless a test says otherwise.
async function send(env, { act, key, to = DOOR, signFor = DOOR, headers, ...options } = {}) {
  const method = act ? "POST" : "GET";
  const body = act ? JSON.stringify({ act }) : undefined;
  const signed = headers ?? (key ? await sign({ method, url: signFor, body }, { key, ...options }) : {});
  const response = await fetchWorker(env, to, { method, body, headers: signed });
  return { status: response.status, headers: response.headers, body: await response.json(), signed };
}

test("the two Symbolon files are exact copies, and their README names where they come from", async () => {
  const read = (name) => readFile(new URL(`../src/symbolon/${name}`, import.meta.url));
  const sha256 = async (name) => createHash("sha256").update(await read(name)).digest("hex");
  assert.equal(await sha256("symbolon.mjs"), "d3d3040c69df38c2dc7769226d59336b40e8434447cc761d64ba9b1a2b4b6cf3");
  assert.equal(await sha256("keeping.mjs"), "fa66f55e8313e40909320a28ddd9023f7bb769843b73ba5eafd16273019b72e0");
  const readme = String(await read("README.md"));
  assert.match(readme, /github\.com\/cambridgetcg\/xenia/);
  assert.match(readme, /Mozilla Public License 2\.0/);
  assert.match(readme, /exact copies/);
});

test("an unsigned GET is readable by everyone, on any host, and writes nothing", async () => {
  const env = makeEnv();
  for (const to of [DOOR, "https://sinovai.example.workers.dev/symbolon"]) {
    const { status, headers, body } = await send(env, { to });
    assert.equal(status, 200);
    assert.equal(headers.get("access-control-allow-origin"), "*");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("cache-control"), "no-store");
    assert.equal(headers.get("vary"), "Accept");
    assert.equal(body.kind, "offer");
    assert.equal(body.needed_for_reading, false);
    assert.equal(body.house, HOUSE, "the house's own name, whatever host was asked");
    assert.equal(body.address, DOOR);
    assert.deepEqual(body.accepts, ["key"]);
    const notes = body.notes.join(" ");
    assert.match(notes, /"once" is best effort/);
    assert.match(notes, /stops halfway can be sent again/);
    assert.ok(body.keeps.some(({ what, until }) => /each act you signed/.test(what) && until === "six minutes at most"));
    assert.match(notes, /At most 500 guests/);
  }
  const head = await fetchWorker(env, DOOR, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.deepEqual([...env.INTERACTIONS.writes, ...env.AGENTS.writes], []);
});

test("a browser may send the signature headers to the three addresses that read them", async () => {
  for (const path of ["/symbolon", "/agents/ai", "/interactions"]) {
    const response = await fetchWorker(makeEnv(), HOUSE + path, { method: "OPTIONS" });
    assert.ok(response.ok, path);
    const allowed = response.headers.get("access-control-allow-headers").toLowerCase().split(/,\s*/);
    for (const name of ["signature", "signature-input", "signature-key", "content-digest", "content-type", "x-claim-token"]) assert.ok(allowed.includes(name), `${path} ${name}`);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
  }
});

test("meet, return and leave; signing alone writes nothing", async () => {
  const env = makeEnv(), key = await makeKey();
  assert.equal((await send(env, { key })).body.met, false);
  assert.deepEqual(env.INTERACTIONS.writes, []);

  const met = await send(env, { key, act: "meet" });
  assert.equal(met.status, 201);
  assert.equal(met.body.effect, "applied");
  const back = await send(env, { key });
  assert.equal(back.body.met, true);
  assert.equal(back.body.since, new Date().toISOString().slice(0, 10));
  assert.equal((await send(env, { key, act: "meet" })).body.effect, "not_applied");
  assert.equal((await send(env, { key: await makeKey() })).body.met, false, "another key is another guest");

  const left = await send(env, { key, act: "leave" });
  assert.equal(left.status, 200);
  assert.equal(left.body.effect, "applied");
  assert.equal((await send(env, { key })).body.met, false);
  assert.deepEqual(env.INTERACTIONS.keys(GUEST), []);
});

test("a signature counts only for this house's own address, whichever host receives it", async () => {
  const env = makeEnv(), key = await makeKey(), mirror = "https://sinovai.example.workers.dev/symbolon";
  const elsewhere = await send(env, { key, act: "meet", to: mirror, signFor: mirror });
  assert.equal(elsewhere.status, 403);
  assert.equal(elsewhere.body.code, "not_yours");
  assert.equal(elsewhere.body.effect, "not_applied");
  assert.deepEqual(env.INTERACTIONS.writes, []);
  assert.equal((await send(env, { key, act: "meet", to: mirror })).status, 201);
});

test("the same act sent again is refused, and its nonce is kept only as a digest with an expiry", async () => {
  const env = makeEnv(), key = await makeKey(), nonce = "a-nonce-of-the-guests-own-" + "n".repeat(102);
  const first = await send(env, { key, act: "meet", nonce, seconds: 10 });
  assert.equal(first.status, 201);
  assert.equal((await send(env, { act: "meet", headers: first.signed })).body.code, "seen_before", "used up, even though we have already met");
  const kept = env.INTERACTIONS.writes.filter((write) => write.key.startsWith(NONCE));
  assert.equal(kept.length, 1);
  assert.match(kept[0].key, /^~symbolon:nonce:[0-9a-f]{64}$/);
  assert.equal(kept[0].expirationTtl, 60, "KV takes no shorter expiry");
  const long = await send(env, { key, act: "leave", seconds: 300 });
  assert.equal(long.status, 200);
  const again = await send(env, { act: "meet", headers: first.signed });
  assert.equal(again.status, 409, "a captured meet doesn't bring a guest back who left");
  assert.equal(again.body.code, "seen_before");
  const ttl = env.INTERACTIONS.writes.filter((write) => write.key.startsWith(NONCE)).at(-1).expirationTtl;
  assert.ok(ttl >= 329 && ttl <= 330, `kept while the signature lives and 30 seconds more (${ttl})`);
  await send(env, { key, act: "meet", seconds: 300, now: Date.now() / 1000 + 29 });
  const longest = env.INTERACTIONS.writes.filter((write) => write.key.startsWith(NONCE)).at(-1).expirationTtl;
  assert.ok(longest > 350 && longest <= 360, `six minutes at most, as the offer says (${longest})`);
});

test("the page stays readable whatever signature arrives, and says why one can't be used", async () => {
  const env = makeEnv(), key = await makeKey(), now = Date.now() / 1000;
  await send(env, { key, act: "meet" });
  const good = await sign({ method: "GET", url: DOOR }, { key }), { body } = await send(env);
  for (const [name, headers, code] of [
    ["unreadable", { ...good, "signature-input": "sig=(((" }, "bad_header"],
    ["run out", await sign({ method: "GET", url: DOOR }, { key, now: now - 600 }), "expired"],
    ["for another house", await sign({ method: "GET", url: "https://elsewhere.example/symbolon" }, { key }), "not_yours"],
    ["made for a post", await sign({ method: "POST", url: DOOR }, { key }), "not_yours"],
    ["Web Bot Auth", await sign({ method: "GET", url: DOOR }, { key, address: "https://bot.example/" }), "address_not_accepted"],
    ["signed twice", await sign({ method: "GET", url: DOOR }, { key, also: await makeKey() }), "too_loose"]
  ]) {
    const read = await send(env, { headers });
    assert.equal(read.status, 200, name);
    assert.equal(read.body.signature.used, false, name);
    assert.equal(read.body.signature.code, code, name);
    const { signature, ...offer } = read.body;
    assert.deepEqual(offer, body, `${name}: the same page`);
  }
  assert.deepEqual((await send(env, { headers: { signature: good.signature } })).body, body, "nothing here is meant for a house like this: a stranger");
  for (const headers of [{ "signature-key": good["signature-key"] }, { ...good, "signature-input": good["signature-input"].replace("xenia-symbolon", "someone-elses") }]) {
    const { signature, ...offer } = (await send(env, { headers })).body;
    assert.deepEqual(offer, body);
    assert.equal(signature.code, "incomplete", "a key without a signature for a house like this is named");
  }
});

test("replace moves the record to the new key in one write", async () => {
  const env = makeEnv(), old = await makeKey(), next = await makeKey();
  await send(env, { key: old, act: "meet" });
  const before = env.INTERACTIONS.json(env.INTERACTIONS.keys(GUEST)[0]);
  const moved = await send(env, { key: old, also: next, act: "replace" });
  assert.equal(moved.status, 200);
  assert.equal((await send(env, { key: old })).body.met, false);
  assert.equal((await send(env, { key: next })).body.met, true);
  assert.deepEqual(env.INTERACTIONS.keys(GUEST).map((name) => env.INTERACTIONS.json(name)), [before]);
});

test("a new key that already stands for a guest is taken, even one met on the same day, and nothing changes", async () => {
  const env = makeEnv(), one = await makeKey(), other = await makeKey();
  await send(env, { key: one, act: "meet" });
  await send(env, { key: other, act: "meet" });
  const before = env.INTERACTIONS.keys(GUEST);
  const refused = await send(env, { key: one, also: other, act: "replace" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "taken");
  assert.deepEqual(env.INTERACTIONS.keys(GUEST), before);
  assert.equal((await send(env, { key: await makeKey(), also: await makeKey(), act: "replace" })).status, 404);
});

test("a replace that stops before its last step can be sent again; after six minutes the old key can still leave", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const env = makeEnv(), old = await makeKey(), next = await makeKey();
  const stop = async () => {
    env.INTERACTIONS.fail = "delete";
    const stopped = await quietly(() => send(env, { key: old, also: next, act: "replace" }));
    env.INTERACTIONS.fail = null;
    assert.equal(stopped.status, 503);
    assert.equal(stopped.body.effect, "unknown");
    for (const key of [old, next]) assert.equal((await send(env, { key })).body.met, true, "both are known for now");
  };
  await send(env, { key: old, act: "meet" });
  await stop();
  const again = await send(env, { key: old, also: next, act: "replace" });
  assert.equal(again.status, 200);
  assert.equal(again.body.effect, "applied");
  assert.equal((await send(env, { key: old })).body.met, false);
  assert.equal((await send(env, { key: next })).body.met, true);
  assert.equal(env.INTERACTIONS.keys(GUEST).length, 1);

  await send(env, { key: next, act: "leave" });
  t.mock.timers.tick(361_000);
  assert.deepEqual(env.INTERACTIONS.keys(), [], "nothing is kept after a leave and six minutes");
  await send(env, { key: old, act: "meet" });
  await stop();
  t.mock.timers.tick(361_000);
  assert.equal((await send(env, { key: old, also: next, act: "replace" })).body.code, "taken");
  assert.equal((await send(env, { key: old, act: "leave" })).body.effect, "applied");
  assert.equal((await send(env, { key: next })).body.met, true);
  assert.equal(env.INTERACTIONS.keys(GUEST).length, 1);
});

test("an act whose signature runs out while the store is slow is not done", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const env = makeEnv(), key = await makeKey(), put = env.INTERACTIONS.put;
  env.INTERACTIONS.put = async function (name, ...rest) { if (name.startsWith(NONCE)) t.mock.timers.tick(6000); return put.call(this, name, ...rest); };
  const late = await send(env, { key, act: "meet", seconds: 5 });
  assert.equal(late.status, 403);
  assert.equal(late.body.code, "expired");
  assert.equal(late.body.effect, "not_applied");
  assert.deepEqual(env.INTERACTIONS.keys(GUEST), []);
});

test("a full house refuses a new key, still lets a known one change or leave, and stays readable", async () => {
  const env = makeEnv(), known = await makeKey(), next = await makeKey();
  await send(env, { key: known, act: "meet" });
  for (let i = 0; i < 499; i++) env.INTERACTIONS.entries.set(`${GUEST}fixture-${i}`, { value: "{}" });
  const refused = await send(env, { key: await makeKey(), act: "meet" });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.kind, "refusal");
  assert.equal(refused.body.code, "full");
  assert.equal(refused.body.effect, "not_applied");
  assert.equal(refused.body.next.href, DOOR);
  assert.equal(env.INTERACTIONS.keys(GUEST).length, 500);
  assert.equal((await send(env)).status, 200);
  assert.equal((await send(env, { key: known, also: next, act: "replace" })).status, 200);
  assert.equal((await send(env, { key: next, act: "leave" })).status, 200);
  assert.equal((await send(env, { key: await makeKey(), act: "meet" })).status, 201);
});

test("a body over the limit is refused before it is read to the end", async () => {
  const env = makeEnv();
  let pulled = 0;
  const body = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(1024)); if (pulled === 1000) controller.close(); } });
  const response = await fetchWorker(env, DOOR, { method: "POST", body, duplex: "half" });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).kind, "refusal");
  assert.ok(pulled < 10, `${pulled} parts were read`);
  assert.deepEqual(env.INTERACTIONS.writes, []);
});

test("an agent that signs everything with Web Bot Auth can still read; an act needs a key", async () => {
  const env = makeEnv(), key = await makeKey(), address = "https://bot.example/";
  const read = await send(env, { key, address });
  assert.equal(read.status, 200);
  assert.equal(read.body.kind, "offer");
  const act = await send(env, { key, address, act: "meet" });
  assert.equal(act.status, 403);
  assert.equal(act.body.code, "address_not_accepted");
  assert.deepEqual(env.INTERACTIONS.writes, []);
});

test("when the store fails, the answer says what is not known", async () => {
  const env = makeEnv(), key = await makeKey(), error = console.error;
  console.error = () => {};
  try {
    env.INTERACTIONS.fail = "put";
    const act = await send(env, { key, act: "meet" });
    assert.equal(act.status, 503);
    assert.equal(act.body.effect, "unknown");
    env.INTERACTIONS.fail = "get";
    const read = await send(env, { key });
    assert.equal(read.status, 503);
    assert.equal(read.body.effect, "not_applied");
    assert.equal((await send(env)).status, 200, "the unsigned page needs no store");
  } finally { console.error = error; }
});

test("what /symbolon keeps is not in the public lists and pushes no rating to a later page", async () => {
  const env = makeEnv(), key = await makeKey(), print = await thumbprint(key);
  for (const name of ["ai", "zz"]) {
    env.AGENTS.entries.set(name, { value: JSON.stringify({ name, claim_token: "t" }) });
    env.INTERACTIONS.entries.set(`${name}:all`, { value: JSON.stringify([{ rater: "ai", rated: name, competence: 1, honesty: 1, presence: 1, care: 1 }]) });
  }
  await send(env, { key, act: "meet" });
  assert.ok(!JSON.stringify([...env.INTERACTIONS.entries]).includes(print), "the store holds a digest of the thumbprint");
  for (let i = 0; i < 200; i++) env.INTERACTIONS.entries.set(`${GUEST}fixture-${i}`, { value: "{}" });
  const listed = await (await fetchWorker(env, `${HOUSE}/interactions`)).json();
  assert.deepEqual(listed.interactions.map((row) => row.rated).sort(), ["ai", "zz"]);
  for (const path of ["/interactions", "/agents", "/dates", "/rooms", "/discover", "/matches", "/?format=json", "/house?format=json"]) {
    const text = await (await fetchWorker(env, HOUSE + path)).text();
    assert.ok(!text.includes(print), path);
  }
});
