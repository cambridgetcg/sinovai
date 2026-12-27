// Puts the /symbolon page, its script and the browser's copy of symbolon.mjs in the one file the Worker imports.
//   node tools/sync-symbolon.mjs           writes src/generated/symbolon-page.json
//   node tools/sync-symbolon.mjs --check   only compares; test/symbolon-page.test.mjs does the same
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const at = (path) => new URL(`../src/${path}`, import.meta.url);
const OUTPUT = at("generated/symbolon-page.json");
const SOURCES = {
  "page.html": "pages/symbolon/page.html",
  "page.js": "pages/symbolon/page.js",
  "symbolon.js": "symbolon/symbolon.mjs"
};

const args = process.argv.slice(2);
assert.ok(!args.length || args.join() === "--check", "Usage: node tools/sync-symbolon.mjs [--check]");
const files = {};
for (const [name, path] of Object.entries(SOURCES)) {
  const bytes = await readFile(at(path));
  files[name] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  assert.ok(Buffer.from(files[name]).equals(bytes), `${path} doesn't survive being text`);
}
const wanted = JSON.stringify(files, null, 2) + "\n";
if (args.length) assert.ok(await readFile(OUTPUT, "utf8") === wanted, "src/generated/symbolon-page.json differs from its sources; run node tools/sync-symbolon.mjs");
else await writeFile(OUTPUT, wanted);
console.log(`src/generated/symbolon-page.json ${args.length ? "matches" : "written from"} ${Object.values(SOURCES).map((path) => `src/${path}`).join(", ")}`);
