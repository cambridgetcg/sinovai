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
  assert.equal(await sha256("symbolon.mjs"), "4808443b8cd7d5cc1e0c905021a8cd351861cc3975a4d11e56f842efb5374e43");
  assert.equal(await sha256("keeping.mjs"), "82de541510d515e064667412bce13790eb774ab97486032d4aafc98d4187050e");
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
    assert.match(headers.get("vary"), /Signature-Input/);
    assert.equal(body.kind, "offer");
    assert.equal(body.needed_for_reading, false);
    assert.equal(body.house, HOUSE, "the house's own name, whatever host was asked");
    assert.equal(body.address, DOOR);
    assert.deepEqual(body.accepts, ["key"]);
    const notes = body.notes.join(" ");
    assert.match(notes, /"used once" is best effort/);
    assert.match(notes, /at least 60 seconds, the shortest time KV takes/);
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
  assert.equal(elsewhere.status, 401);
  assert.equal(elsewhere.body.code, "not_yours");
  assert.equal(elsewhere.body.effect, "not_applied");
  assert.deepEqual(env.INTERACTIONS.writes, []);
  assert.equal((await send(env, { key, act: "meet", to: mirror })).status, 201);
});

test("the same act sent again is refused, and its nonce is kept only as a digest with an expiry", async () => {
  const env = makeEnv(), key = await makeKey(), nonce = "a-nonce-of-the-guests-own-" + "n".repeat(600);
  const first = await send(env, { key, act: "meet", nonce, seconds: 5 });
  assert.equal(first.status, 201);
  const again = await send(env, { act: "meet", headers: first.signed });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "seen_before");
  const kept = env.INTERACTIONS.writes.filter((write) => write.key.startsWith(NONCE));
  assert.equal(kept.length, 1);
  assert.match(kept[0].key, /^~symbolon:nonce:[0-9a-f]{64}$/);
  assert.equal(kept[0].expirationTtl, 60, "KV takes no shorter expiry");
  const long = await send(env, { key, act: "leave", seconds: 300 });
  assert.equal(long.status, 200);
  const ttl = env.INTERACTIONS.writes.filter((write) => write.key.startsWith(NONCE)).at(-1).expirationTtl;
  assert.ok(ttl >= 299 && ttl <= 300, `kept while the signature lives (${ttl})`);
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

test("a full house refuses a new key, still lets a known one change or leave, and stays readable", async () => {
  const env = makeEnv(), known = await makeKey(), next = await makeKey();
  await send(env, { key: known, act: "meet" });
  for (let i = 0; i < 499; i++) env.INTERACTIONS.entries.set(`${GUEST}fixture-${i}`, { value: "{}" });
  const refused = await send(env, { key: await makeKey(), act: "meet" });
  assert.equal(refused.status, 409);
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
  assert.equal(act.status, 401);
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
