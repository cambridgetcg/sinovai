// What a person's browser gets at /symbolon, and the two scripts that page loads:
// its own, and an exact copy of src/symbolon/symbolon.mjs, so the page signs with the
// file this house checks with. The bytes are put in src/generated/symbolon-page.json
// by tools/sync-symbolon.mjs. Nothing here reads storage or a signature.
// Every signed request, and every answer for a program, is src/symbolon-house.js's.
import { createSurfaceProblem, createSurfaceProblemResponse, negotiateSurfaceResource } from "@agenttool/xenia/surface-0.1";
import FILES from "./generated/symbolon-page.json" with { type: "json" };
import { CANONICAL_ORIGIN } from "./site-index.js";
import { SYMBOLON_PATH } from "./symbolon-house.js";

const HEADERS = Object.freeze({
  "Cache-Control": "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff"
});
const PAGE_CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SCRIPTS = Object.freeze({
  [`${SYMBOLON_PATH}/page.js`]: FILES["page.js"],
  [`${SYMBOLON_PATH}/symbolon.js`]: FILES["symbolon.js"]
});

// The address by the house's own name: the kit that negotiates takes no http: address, and plain `wrangler dev` has one.
const ADDRESS = CANONICAL_ORIGIN + SYMBOLON_PATH;

function notAcceptable() {
  return createSurfaceProblemResponse(createSurfaceProblem({
    type: `${CANONICAL_ORIGIN}/problems/not-acceptable`,
    title: "No acceptable symbolon representation",
    status: 406,
    code: "not_acceptable",
    detail: "Unsigned, this address answers in application/json or text/html.",
    retryable: false,
    terminal: false,
    nextActions: [{ rel: "retry_with_json", href: ADDRESS, accept: "application/json", description: "Read how it works as JSON." }],
    docs: ["https://github.com/cambridgetcg/sinovai#known-again-by-your-own-key"]
  }), { headers: { ...HEADERS, "Access-Control-Allow-Origin": "*" } });
}

// Returns null for whatever is not a person's page load; the Worker then answers as JSON.
export function createSymbolonPageResponse(request) {
  const { method, headers } = request;
  if (method !== "GET" && method !== "HEAD") return null;
  const url = new URL(request.url);
  const send = (response) => method === "HEAD" ? new Response(null, response) : response;
  if (Object.hasOwn(SCRIPTS, url.pathname)) {
    return send(new Response(SCRIPTS[url.pathname], { headers: { ...HEADERS, "Content-Type": "text/javascript; charset=utf-8" } }));
  }
  if (url.pathname !== SYMBOLON_PATH) return null;
  if (headers.has("signature") || headers.has("signature-input") || url.searchParams.get("format") === "json") return null;
  const representation = negotiateSurfaceResource({
    id: "symbolon", href: ADDRESS, representations: ["application/json", "text/html"],
    default_media_type: "application/json", auth: "none"
  }, headers.get("accept"));
  if (representation === "application/json") return null;
  if (representation !== "text/html") return send(notAcceptable());
  return send(new Response(FILES["page.html"], {
    headers: {
      ...HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": PAGE_CSP,
      "Vary": "Accept",
      // The page's own text names no canonical, so it travels as a header, as it does for /rest.
      "Link": `<${ADDRESS}>; rel="canonical"`
    }
  }));
}
