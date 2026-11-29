// Operator reads of tenant KV data. redis-proxy owns the KV hash layout,
// listing cursor, and stored-size checks, so Control calls its KV read routes
// instead of reading the DB 1 buckets itself.

import {
  ControlAbort,
  controlAbortResponse,
  errorMessage,
  jsonError,
  jsonResponse,
  requireControlLog,
  requireControlRedis,
} from "control-shared";
import { activeBundleField, readActiveBundles } from "control-active-bundles";
import { parseListLimit } from "control-lib";
import { base64ToBytes } from "base64.js";
import { BodyTooLargeError, readBoundedText } from "shared-bounded-body";
import { withInternalAuth } from "shared-internal-auth";
import { discardResponseBody } from "shared-respond";
import { isValidKvId, isValidRuntimeLoadNs } from "shared-ns-pattern";

const DEFAULT_KEY_PAGE = 100;
const MAX_KEY_PAGE = 1000;
// redis-proxy's KV key grammar, applied to keys and list prefixes.
const MAX_KEY_BYTES = 512;
const LIST_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
// A 25 MiB value plus Base64 and JSON envelope overhead.
const VALUE_RESPONSE_MAX_BYTES = 36 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 10_000;
const utf8 = new TextEncoder();

class KvBackendError extends Error {}

/**
 * @typedef {Record<string, unknown> & { REDIS_PROXY_URL?: unknown }} KvEnv
 */

/**
 * @param {{ env: KvEnv, method: string, url: URL, ns: string, subPath: string[], requestId: string }} args
 */
export async function handle({ env, method, url, ns, subPath, requestId }) {
  if (method !== "GET") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }
  if (subPath.length === 0) return await listKvNamespaces({ ns, requestId });

  const [id, leaf] = subPath;
  if (subPath.length !== 2 || (leaf !== "keys" && leaf !== "value")) {
    return jsonError(404, "not_found", "Not found");
  }
  if (!isValidKvId(id)) {
    return jsonError(400, "invalid_kv_namespace", `Invalid KV namespace id ${JSON.stringify(id)}`);
  }
  if (!isValidRuntimeLoadNs(ns)) {
    return jsonError(400, "invalid_namespace", `Namespace ${JSON.stringify(ns)} cannot hold KV data`);
  }
  const proxyBase = typeof env.REDIS_PROXY_URL === "string" && env.REDIS_PROXY_URL
    ? env.REDIS_PROXY_URL.replace(/\/+$/, "")
    : null;
  if (!proxyBase) return jsonError(503, "kv_unavailable", "KV reads are not configured");

  const context = { env, proxyBase, ns, id, requestId };
  try {
    if (leaf === "keys") return await listKeys(context, url);
    // The key travels in the query: as a path segment, keys such as `.` and
    // `..` would be resolved away by URL parsing before Control sees them.
    return await readValue(context, url.searchParams.get("key") ?? "");
  } catch (err) {
    if (!(err instanceof KvBackendError)) throw err;
    requireControlLog()("warn", "kv_backend_failed", {
      request_id: requestId,
      namespace: ns,
      kv_namespace: id,
      error_message: err.message,
    });
    return jsonError(502, "kv_backend_error", "KV backend request failed");
  }
}

/** @param {{ ns: string, requestId: string }} args */
async function listKvNamespaces({ ns, requestId }) {
  /** @type {Map<string, Array<{ worker: string, version: string, binding: string }>>} */
  const byId = new Map();
  try {
    for (const bundle of await readActiveBundles(requireControlRedis(), ns)) {
      const bindings = /** @type {Record<string, unknown>} */ (activeBundleField(bundle, "bindings", "object"));
      for (const [binding, spec] of Object.entries(bindings)) {
        const { type, id } = spec && typeof spec === "object"
          ? /** @type {{ type?: unknown, id?: unknown }} */ (spec)
          : {};
        if (type !== "kv") continue;
        if (!isValidKvId(id)) {
          throw new ControlAbort(500, "corrupt_meta", {
            message: `Corrupt __meta__ field bindings for ${bundle.worker}/${bundle.version}`,
            name: bundle.worker,
            version: bundle.version,
            stage: "bindings_shape",
          });
        }
        const kvId = /** @type {string} */ (id);
        const refs = byId.get(kvId) ?? [];
        refs.push({ worker: bundle.worker, version: bundle.version, binding });
        byId.set(kvId, refs);
      }
    }
  } catch (err) {
    if (err instanceof ControlAbort) return controlAbortResponse(err);
    throw err;
  }
  const kvNamespaces = [...byId.keys()].toSorted()
    .map((id) => ({ id, bindings: /** @type {Array<unknown>} */ (byId.get(id)) }));
  requireControlLog()("info", "kv_namespaces_listed", {
    request_id: requestId,
    namespace: ns,
    count: kvNamespaces.length,
  });
  return jsonResponse(200, { namespace: ns, kvNamespaces });
}

/**
 * @typedef {{ env: KvEnv, proxyBase: string, ns: string, id: string, requestId: string }} KvContext
 */

/** @param {KvContext} context @param {URL} url */
async function listKeys({ env, proxyBase, ns, id, requestId }, url) {
  const limit = parseListLimit(url.searchParams.get("limit"), {
    defaultLimit: DEFAULT_KEY_PAGE,
    maxLimit: MAX_KEY_PAGE,
  });
  if (limit === null) return jsonError(400, "invalid_limit", "limit must be a positive integer");
  const prefix = url.searchParams.get("prefix") ?? "";
  if (utf8.encode(prefix).byteLength > MAX_KEY_BYTES) {
    return jsonError(400, "invalid_prefix", `prefix exceeds ${MAX_KEY_BYTES} bytes`);
  }
  const cursor = url.searchParams.get("cursor");

  /** @type {Record<string, string>} */
  const params = { ns, id, limit: String(limit) };
  if (prefix) params.prefix = prefix;
  if (cursor !== null) params.cursor = cursor;
  const response = await proxyGet(env, proxyBase, "/kv/list", params);
  // redis-proxy validates the opaque cursor; every other input was checked above.
  if (response.status === 400) {
    await discardResponseBody(response);
    return jsonError(400, "invalid_cursor", "cursor must be a cursor returned by this endpoint");
  }
  const body = await readProxyJson(response, LIST_RESPONSE_MAX_BYTES);
  const page = /** @type {{ keys?: unknown, list_complete?: unknown, cursor?: unknown }} */ (body);
  if (
    !Array.isArray(page.keys) ||
    typeof page.list_complete !== "boolean" ||
    (!page.list_complete && typeof page.cursor !== "string")
  ) {
    throw new KvBackendError("malformed KV list response");
  }
  const keys = page.keys.map((entry) => {
    const name = entry && typeof entry === "object" ? /** @type {{ name?: unknown }} */ (entry).name : undefined;
    if (typeof name !== "string") throw new KvBackendError("malformed KV list entry");
    return { name };
  });

  requireControlLog()("info", "kv_keys_listed", {
    request_id: requestId,
    namespace: ns,
    kv_namespace: id,
    count: keys.length,
  });
  return jsonResponse(200, {
    namespace: ns,
    kvNamespace: id,
    keys,
    cursor: page.list_complete ? null : page.cursor,
  });
}

/** @param {KvContext} context @param {string} key */
async function readValue({ env, proxyBase, ns, id, requestId }, key) {
  if (!key || utf8.encode(key).byteLength > MAX_KEY_BYTES) {
    return jsonError(400, "invalid_key", `KV key must be 1 to ${MAX_KEY_BYTES} bytes`);
  }
  const response = await proxyGet(env, proxyBase, "/kv/get-with-metadata", { ns, id, key });
  const body = /** @type {{ value_b64?: unknown, metadata?: unknown }} */ (
    await readProxyJson(response, VALUE_RESPONSE_MAX_BYTES)
  );
  const log = requireControlLog();
  if (body.value_b64 === null) {
    log("info", "kv_value_read", {
      request_id: requestId, namespace: ns, kv_namespace: id, found: false,
    });
    return jsonError(404, "kv_key_not_found", "KV key not found");
  }
  if (typeof body.value_b64 !== "string") throw new KvBackendError("malformed KV value response");
  let value;
  try {
    value = /** @type {Uint8Array<ArrayBuffer>} */ (base64ToBytes(body.value_b64));
  } catch {
    throw new KvBackendError("malformed KV value encoding");
  }

  /** @type {Record<string, string>} */
  const headers = {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (body.metadata != null) headers["x-wdl-kv-metadata"] = asciiJson(body.metadata);
  log("info", "kv_value_read", {
    request_id: requestId, namespace: ns, kv_namespace: id, found: true, value_bytes: value.byteLength,
  });
  return new Response(value, { status: 200, headers });
}

// Header values must be ASCII; \u escapes keep the JSON text equivalent.
/** @param {unknown} value */
function asciiJson(value) {
  return JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/**
 * @param {KvEnv} env @param {string} proxyBase @param {string} path
 * @param {Record<string, string>} params
 */
async function proxyGet(env, proxyBase, path, params) {
  const url = new URL(`${proxyBase}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  try {
    return await fetch(url, {
      headers: withInternalAuth(undefined, env),
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch (err) {
    throw new KvBackendError(`KV backend request failed: ${errorMessage(err)}`);
  }
}

/** @param {Response} response @param {number} maxBytes */
async function readProxyJson(response, maxBytes) {
  if (!response.ok) {
    await discardResponseBody(response);
    throw new KvBackendError(`KV backend returned ${response.status}`);
  }
  let text;
  try {
    text = await readBoundedText(response, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw new KvBackendError("KV backend response exceeds its cap");
    throw new KvBackendError("KV backend response body failed");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KvBackendError("KV backend response is not a JSON object");
  }
  return parsed;
}
