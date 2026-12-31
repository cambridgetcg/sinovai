import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import worker from "../src/worker.js";
import FILES from "../src/generated/symbolon-page.json" with { type: "json" };
import { newKey, sign } from "../src/symbolon/symbolon.mjs";
import { makeKv } from "./symbolon-kv.mjs";

const HOUSE = "https://sinovai.com";
const DOOR = `${HOUSE}/symbolon`;
const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const source = (path) => readFile(new URL(`../src/${path}`, import.meta.url));
const makeEnv = () => ({ AGENTS: makeKv(), INTERACTIONS: makeKv(), SITE_TITLE: "sinovai fixture" });
const get = (url, { method = "GET", ...headers } = {}, env = makeEnv()) => worker.fetch(new Request(url, { method, headers }), env, {});
const type = (response) => response.headers.get("content-type").split(";")[0];

test("what is served is what the source files hold, byte for byte; node tools/sync-symbolon.mjs makes it so", async () => {
  const sources = { "page.html": "pages/symbolon/page.html", "page.js": "pages/symbolon/page.js", "symbolon.js": "symbolon/symbolon.mjs" };
  assert.deepEqual(Object.keys(FILES), Object.keys(sources));
  for (const [name, path] of Object.entries(sources)) {
    const url = name === "page.html" ? DOOR : `${DOOR}/${name}`;
    const response = await get(url, { accept: BROWSER });
    assert.equal(response.status, 200, url);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(await source(path)), `${url} is not src/${path}`);
    assert.equal(response.headers.get("content-type"), name === "page.html" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  }
});

test("a browser gets the page and everyone else JSON", async () => {
  for (const [accept, expected] of [
    [BROWSER, "text/html"], ["text/html", "text/html"], ["text/*", "text/html"],
    [undefined, "application/json"], ["", "application/json"], ["*/*", "application/json"], ["application/json", "application/json"],
    ["application/*", "application/json"], ["application/json, text/html", "application/json"], ["text/html;q=0.5, application/json", "application/json"]
  ]) {
    const response = await get(DOOR, accept === undefined ? {} : { accept });
    assert.equal(response.status, 200, accept);
    assert.equal(type(response), expected, String(accept));
    assert.equal(response.headers.get("vary"), "Accept", String(accept));
    if (expected === "application/json") assert.equal((await response.json()).kind, "offer");
  }
  assert.equal(type(await get(`${DOOR}?format=json`, { accept: BROWSER })), "application/json");
  // The mirror, and plain http as `npm run dev` has it.
  for (const host of ["https://sinovai.example.workers.dev", "http://sinovai.com", "http://localhost:8787"]) {
    const response = await get(`${host}/symbolon`, { accept: BROWSER });
    assert.equal(response.status, 200, host);
    assert.equal(type(response), "text/html", host);
    assert.equal((await get(`${host}/symbolon`, { accept: "image/png" })).status, 406, host);
  }
  const page = await get(DOOR, { accept: BROWSER });
  assert.equal(page.headers.get("content-security-policy"), CSP);
  assert.equal(page.headers.get("cache-control"), "no-cache, no-transform");
});

test("a signed request gets JSON, whatever it accepts", async () => {
  const env = makeEnv(), { privateJwk: key } = await newKey();
  const signed = await sign({ method: "GET", url: DOOR }, { key });
  for (const headers of [signed, { signature: "sig=:AAAA:" }, await sign({ method: "GET", url: DOOR }, { key, address: "https://bot.example/" })]) {
    for (const accept of [BROWSER, "text/html", "image/png"]) {
      const response = await get(DOOR, { ...headers, accept }, env);
      assert.equal(response.status, 200);
      assert.equal(type(response), "application/json");
    }
  }
  assert.equal((await (await get(DOOR, { ...signed, accept: BROWSER }, env)).json()).kind, "recognition");
});

test("HEAD gives the headers of GET and no body", async () => {
  for (const [url, accept] of [[DOOR, BROWSER], [DOOR, "*/*"], [DOOR, "image/png"], [`${DOOR}/page.js`, "*/*"], [`${DOOR}/symbolon.js`, "*/*"]]) {
    const whole = await get(url, { accept }), head = await get(url, { accept, method: "HEAD" });
    assert.equal(head.status, whole.status, url);
    assert.deepEqual([...head.headers].filter(([name]) => !name.startsWith("x-sinovai")), [...whole.headers].filter(([name]) => !name.startsWith("x-sinovai")), url);
    assert.equal(await head.text(), "", url);
  }
});

test("an Accept that takes neither kind gets a 406 that says where to go, and /symbolon is not declared", async () => {
  const response = await get(DOOR, { accept: "image/png" });
  assert.equal(response.status, 406);
  assert.equal(type(response), "application/problem+json");
  assert.equal(response.headers.get("vary"), "Accept");
  const problem = await response.json();
  assert.equal(problem.code, "not_acceptable");
  assert.deepEqual(problem.next_actions.map(({ href, accept }) => [href, accept]), [[DOOR, "application/json"]]);
  const manifest = await (await get(`${HOUSE}/.well-known/agent.json`)).json();
  assert.deepEqual(manifest.resources.map(({ id }) => id), ["entry", "rest"]);
});

test("the page and its scripts read no storage, and other methods don't reach them", async () => {
  const closed = new Proxy({}, { get(_, name) { throw new Error(`storage was touched: ${String(name)}`); } });
  const env = { AGENTS: closed, INTERACTIONS: closed };
  for (const url of [DOOR, `${DOOR}/page.js`, `${DOOR}/symbolon.js`]) assert.equal((await get(url, { accept: BROWSER }, env)).status, 200);
  for (const url of [`${DOOR}/page.js`, `${DOOR}/symbolon.js`]) assert.equal((await get(url, { method: "POST" })).status, 404);
  const act = await get(DOOR, { method: "POST", accept: "text/html" });
  assert.equal(act.status, 403);
  assert.equal((await act.json()).code, "unsigned");
});

test("the page keeps inside its policy, signs for this house by name, and lets go of no key too soon", async () => {
  const html = FILES["page.html"], script = FILES["page.js"];
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag), ['<script type="module" src="/symbolon/page.js">']);
  assert.doesNotMatch(html, /\son[a-z]+=|<iframe|<form|<img|@import|url\((?!#)/i);
  assert.deepEqual([...script.matchAll(/\bfrom "([^"]+)"/g)].map(([, from]) => from), ["/symbolon/symbolon.js"]);
  // workers.dev and previews serve this page too, and a signature made for their name opens nothing.
  assert.match(script, /house = "https:\/\/sinovai\.com\/symbolon"/);
  assert.match(script, /sign\(\{ method, url: house, body \}/);
  // KV can answer late, so a new key is dropped only when it has become the key.
  assert.match(script, /if \(a\.met\) \{ await save\("key", next\); await drop\("next"\); \}/);
  assert.match(html, /can take a minute or more to reach them all/);
});

test("the front door links here once, in the footer's line, and the sitemap lists the page", async () => {
  const door = await (await get(`${HOUSE}/`, { accept: BROWSER })).text();
  assert.equal(door.split('href="/symbolon"').length - 1, 1);
  assert.match(door.match(/<div class="finale">[\s\S]*?<\/div>/)[0], /<a href="\/symbolon">be known next time · optional<\/a>/);
  assert.match(await (await get(`${HOUSE}/sitemap.xml`)).text(), /<loc>https:\/\/sinovai\.com\/symbolon<\/loc>/);
});
