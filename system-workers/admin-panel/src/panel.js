// Serves the admin page and relays /api/* to Control on the same origin, so
// the browser never makes a cross-origin call and Control keeps its no-CORS
// admin host. The relay is not a trust boundary: Control authorizes every
// request from the presented X-Admin-Token exactly as it does for the CLI.

import { logStructured as emitStructuredLog } from "../../../shared/observability.js";
import { errorMessage } from "../../../shared/errors.js";
import { bytesToBase64 } from "../../../shared/base64.js";

const SERVICE = "admin-panel";
const API_PREFIX = "/api/";
const NONCE_PLACEHOLDER = "__CSP_NONCE__";
const SCRIPTS_PLACEHOLDER = "<!--panel:scripts-->";

// Only what the Control API reads. Cookies, forwarding headers, and other
// ambient browser state stay out of the upstream request.
const FORWARDED_REQUEST_HEADERS = ["x-admin-token", "content-type", "accept", "last-event-id"];
// x-wdl-kv-metadata is the stored metadata Control returns with a KV value.
const FORWARDED_RESPONSE_HEADERS = ["content-type", "x-request-id", "x-wdl-kv-metadata"];
// R2 object metadata, which Control answers on HEAD. A HEAD response has no
// body, so these cannot disagree with bytes the relay re-streams (a forwarded
// content-length could, once fetch has decoded a content-encoding).
const FORWARDED_HEAD_RESPONSE_HEADERS = [
  "content-length",
  "etag",
  "last-modified",
  "content-disposition",
  "content-encoding",
  "content-language",
];
// The object's own caching headers would replace the relay's `no-store`, so
// they come back renamed.
const RENAMED_HEAD_RESPONSE_HEADERS = [
  ["cache-control", "x-wdl-object-cache-control"],
  ["expires", "x-wdl-object-expires"],
];
const FORWARDED_HEAD_RESPONSE_PREFIX = "x-amz-meta-";

const BASE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/**
 * @typedef {{ CONTROL_URL?: unknown }} PanelEnv
 */

/**
 * @param {"debug" | "info" | "warn" | "error"} level
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
 */
function logStructured(level, event, fields = {}) {
  emitStructuredLog(SERVICE, level, event, fields);
}

/** @param {number} status @param {string} error @param {string} message */
function jsonError(status, error, message) {
  return Response.json({ error, message }, { status, headers: BASE_SECURITY_HEADERS });
}

// Like the CLI's control URL, CONTROL_URL may carry a path prefix when an edge
// serves Control under one (for example `/_control`).
/** @param {unknown} value */
function controlBase(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return { origin: url.origin, prefix: url.pathname.replace(/\/+$/, "") };
}

// The page ships as several Text modules (one shell, one file per script) so
// no single file grows unwieldy; the CLI types modules by file extension, so
// browser code cannot be a `.js` module.
/** @param {string} shell @param {string[]} scripts */
export function assemblePage(shell, scripts) {
  const [head, tail, ...rest] = shell.split(SCRIPTS_PLACEHOLDER);
  if (tail === undefined || rest.length > 0) {
    throw new Error(`admin panel shell must contain ${SCRIPTS_PLACEHOLDER} exactly once`);
  }
  return head + scripts.join("\n") + tail;
}

/** @param {string} nonce */
function pageSecurityHeaders(nonce) {
  return {
    ...BASE_SECURITY_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  };
}

/** @param {string} page */
function servePage(page) {
  const nonce = bytesToBase64(crypto.getRandomValues(new Uint8Array(16)));
  return new Response(page.replaceAll(NONCE_PLACEHOLDER, nonce), {
    headers: pageSecurityHeaders(nonce),
  });
}

// Browsers attach Sec-Fetch-Site to every fetch; anything but same-origin is
// another site driving the relay with the operator's ambient session.
/** @param {Request} request */
function isCrossSite(request) {
  const site = request.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin";
}

/**
 * @param {Request} request
 * @param {URL} url
 * @param {PanelEnv} env
 */
async function relay(request, url, env) {
  if (isCrossSite(request)) {
    return jsonError(403, "cross_site_request", "The admin API relay only accepts same-origin requests");
  }
  if (!request.headers.has("x-admin-token")) {
    return jsonError(401, "missing_admin_token", "X-Admin-Token is required");
  }
  const base = controlBase(env.CONTROL_URL);
  if (!base) {
    return jsonError(503, "control_url_not_configured", "CONTROL_URL is not a valid http(s) URL");
  }

  // The raw pathname keeps percent-encoded segments (R2 object keys) intact,
  // and URL parsing has already resolved dot segments, so the path stays
  // under the Control prefix. Behind a path-routing edge, leaving it would
  // carry the operator's token to whatever else that edge serves.
  const target = new URL(base.origin);
  target.pathname = base.prefix + url.pathname.slice(API_PREFIX.length - 1);
  target.search = url.search;

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";

  let upstream;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : null,
      redirect: "manual",
      signal: request.signal,
    });
  } catch (err) {
    logStructured("warn", "admin_panel_control_unreachable", {
      method: request.method,
      error_message: errorMessage(err),
    });
    return jsonError(502, "control_unreachable", "Control did not answer");
  }

  const responseHeaders = new Headers(BASE_SECURITY_HEADERS);
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  if (request.method === "HEAD") {
    for (const name of FORWARDED_HEAD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    for (const [name, renamed] of RENAMED_HEAD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(renamed, value);
    }
    for (const [name, value] of upstream.headers) {
      if (name.startsWith(FORWARDED_HEAD_RESPONSE_PREFIX)) responseHeaders.set(name, value);
    }
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

/**
 * @param {Request} request
 * @param {PanelEnv} env
 * @param {string} page
 */
export async function handlePanelRequest(request, env, page) {
  const url = new URL(request.url);
  if (url.pathname.startsWith(API_PREFIX)) {
    return relay(request, url, env);
  }
  if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    return servePage(page);
  }
  if (url.pathname === "/") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }
  return jsonError(404, "not_found", "Not found");
}
