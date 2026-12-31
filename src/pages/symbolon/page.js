// 符 · the page's half. It signs with the same file the house verifies with.
import { sign, thumbprint } from "/symbolon/symbolon.js";
const $ = id => document.getElementById(id), tally = $("tally"), buttons = [...document.querySelectorAll("[data-act]")];
const there = location.origin + "/symbolon", house = "https://sinovai.com/symbolon";   // a signature counts for the house's own name, whichever host is asked

// The key lives in IndexedDB as an object whose private half the browser won't hand out, even to this page.
const db = () => new Promise((ok, no) => { const r = indexedDB.open("symbolon", 1); r.onupgradeneeded = () => r.result.createObjectStore("keys"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const store = async (mode, work) => { const d = await db(); try { return await new Promise((ok, no) => { const t = d.transaction("keys", mode), r = work(t.objectStore("keys")); t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error); }); } finally { d.close(); } };
const load = name => store("readonly", s => s.get(name)), save = (name, key) => store("readwrite", s => s.put(key, name)), drop = name => store("readwrite", s => s.delete(name));
async function make() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const { kty, crv, x } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kty, crv, x, secret: pair.privateKey };
}

// The broken edge: one step for each byte of the key's thumbprint.
function edge(print) {
  const bytes = Uint8Array.from(atob(print.replaceAll("-", "+").replaceAll("_", "/") + "="), c => c.charCodeAt(0)), step = 280 / (bytes.length + 1);
  return ["220,10", ...Array.from(bytes, (b, i) => `${(220 + (b / 255 - .5) * 34).toFixed(1)},${(10 + step * (i + 1)).toFixed(1)}`), "220,290"];
}
const draw = (print, which) => {
  const e = edge(print), line = "L" + e.join("L");
  if (which !== "theirs") { const d = `M140,10${line}L140,290Q130,290 130,280L130,20Q130,10 140,10Z`; $("left").setAttribute("d", d); $("cutL").setAttribute("d", d); }
  if (which !== "mine") { const d = `M300,10${line}L300,290Q310,290 310,280L310,20Q310,10 300,10Z`; $("right").setAttribute("d", d); $("cutR").setAttribute("d", d); }
  $("seam").setAttribute("d", "M" + e.join("L"));
};

async function ask(act, key, also) {
  const body = act ? JSON.stringify({ act }) : undefined, method = act ? "POST" : "GET";
  const signed = await sign({ method, url: house, body }, { key, also });
  const response = await fetch(there, { method, body, headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...signed } });
  const answer = await response.json();
  $("wire").textContent = `${method} /symbolon\n${Object.entries(signed).map(([k, v]) => `${k}: ${v}`).join("\n")}${body ? `\n\n${body}` : ""}\n\n${response.status}\n${JSON.stringify(answer, null, 2)}`;
  if (answer.kind === "refusal") throw new Error(answer.detail);
  if (answer.signature) throw new Error(answer.signature.detail);
  return answer;
}
const date = since => new Date(since + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
function show(state, words, acts) {
  tally.dataset.state = state; $("says").textContent = words;
  for (const b of buttons) b.hidden = !acts.includes(b.dataset.act);
}
const known = ["return", "other", "replace", "leave"];
const greet = a => show("fits", `It fits. We’ve known this key since ${date(a.since)}.`, known);
const strangers = words => show("stranger", words, ["meet"]);

const does = {
  async meet() { const key = await load("key") ?? await make(); await save("key", key); draw(await thumbprint(key)); greet(await ask("meet", key)); },
  async return() {
    const key = await load("key"); draw(await thumbprint(key)); show("apart", "…", known);
    const a = await ask(null, key); if (a.met) return greet(a);
    show("alone", "You have a half, but this house has none to match it.", ["meet", "leave"]);
  },
  async other() {
    const mine = await load("key"), stranger = await make(); draw(await thumbprint(mine), "theirs"); draw(await thumbprint(stranger), "mine");
    const a = await ask(null, stranger); show("wrong", a.met ? "That shouldn’t fit." : "Another key, another edge. It doesn’t fit, so the house says it hasn’t met them.", ["return", "leave"]);
  },
  async replace() {
    const old = await load("key"), next = await load("next") ?? await make(); await save("next", next);
    show("apart", "Signing with both keys…", known); const a = await ask("replace", old, next);
    await save("key", next); await drop("next"); draw(await thumbprint(next));
    show("fits", `New edge, same guest, since ${date(a.since)}. The old key opens nothing now.`, known);
  },
  async leave() { const a = await ask("leave", await load("key")); await drop("key"); await drop("next"); strangers(a.effect === "applied" ? "Both halves are gone. You’re welcome back any time, as anyone." : "There was no half here to delete. Yours is gone too."); },
};
async function act(name) {
  for (const b of buttons) b.disabled = true;
  try { await does[name](); }
  catch (error) { $("says").textContent = `That didn’t work: ${error.message}`; }
  for (const b of buttons) b.disabled = false;
}
for (const b of buttons) b.addEventListener("click", () => act(b.dataset.act));

try {
  const next = await load("next"), key = await load("key");
  if (key && next) { const a = await ask(null, next).catch(() => ({})); if (a.met) { await save("key", next); await drop("next"); } }   // a change whose answer never came; until the house knows the new key, keep both
  if (key) await act("return"); else { await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"]); strangers("You’re a stranger here. That’s fine."); }
} catch { strangers("This browser can’t make this kind of key, or isn’t letting the page keep one. You’re still welcome."); for (const b of buttons) b.hidden = true; }
