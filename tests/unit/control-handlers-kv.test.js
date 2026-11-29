import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  controlSharedHarnessUrl,
  createControlHandlerState,
  importControlHandler,
  installControlHandlerState,
} from "../helpers/control-handler-harness.js";
import { compileControlGraph } from "../helpers/load-control-lib.js";
import {
  importSpecifierReplacements,
  repositoryFileUrl,
  repositoryModuleDataUrl,
} from "../helpers/load-shared-module.js";
import { installMockGlobal } from "../helpers/mock-global.js";
import { createFakeRedis } from "../helpers/mocks/fake-redis.js";
import { assertJsonResponse, readJsonResponse } from "../helpers/response-json.js";

const GLOBAL = "__kvHandlerState";
const handlerState = installControlHandlerState(GLOBAL, createControlHandlerState({ logs: [] }));
const { libUrl, workerContractUrl, sharedNsUrl } = await compileControlGraph();
const activeBundlesUrl = repositoryModuleDataUrl("control/active-bundles.js", importSpecifierReplacements({
  "control-shared": controlSharedHarnessUrl(GLOBAL),
  "control-lib": libUrl,
  "shared-worker-contract": workerContractUrl,
}));
const { handle } = await importControlHandler("control/handlers/kv.js", {
  globalName: GLOBAL,
  replacements: {
    "control-active-bundles": activeBundlesUrl,
    "control-lib": libUrl,
    "base64.js": repositoryFileUrl("shared/base64.js"),
    "shared-bounded-body": repositoryFileUrl("shared/bounded-body.js"),
    "shared-internal-auth": repositoryFileUrl("shared/internal-auth.js"),
    "shared-ns-pattern": sharedNsUrl,
    "shared-respond": repositoryFileUrl("shared/respond.js"),
  },
});

const ENV = { REDIS_PROXY_URL: "http://redis-proxy.test/", WDL_INTERNAL_AUTH_TOKEN: "mesh-token" };

/** @type {Array<{ url: URL, auth: string | null }>} */
let proxyCalls = [];
/** @type {(url: URL) => Response} */
let proxyReply = () => Response.json({});
const restoreFetch = installMockGlobal("fetch", /** @type {typeof fetch} */ (async (input, init) => {
  const url = new URL(String(input));
  proxyCalls.push({ url, auth: new Headers(init?.headers).get("x-wdl-internal-auth") });
  return proxyReply(url);
}));
after(restoreFetch);

function reset() {
  const redis = createFakeRedis();
  redis.hashes.set("routes:demo", { api: "v2", jobs: "v1" });
  redis.hashes.set("worker:demo:api:v:2", {
    __meta__: JSON.stringify({ bindings: { CACHE: { type: "kv", id: "cache" }, Q: { type: "queue", id: "q" } } }),
  });
  redis.hashes.set("worker:demo:jobs:v:1", {
    __meta__: JSON.stringify({ bindings: { STORE: { type: "kv", id: "cache" }, SESSIONS: { type: "kv", id: "sessions" } } }),
  });
  handlerState.redis = redis;
  handlerState.logs.length = 0;
  proxyCalls = [];
  return redis;
}

/** @param {string} path @param {{ method?: string, env?: Record<string, unknown> }} [options] */
function call(path, { method = "GET", env = ENV } = {}) {
  const url = new URL(`https://ctl.example${path}`);
  const subPath = url.pathname.split("/").filter(Boolean).slice(3);
  return handle({ env, method, url, ns: "demo", subPath, requestId: "rid-kv" });
}

test("kv lists namespaces bound by active workers", async () => {
  reset();
  await assertJsonResponse(await call("/ns/demo/kv"), 200, {
    namespace: "demo",
    kvNamespaces: [
      {
        id: "cache",
        bindings: [
          { worker: "api", version: "v2", binding: "CACHE" },
          { worker: "jobs", version: "v1", binding: "STORE" },
        ],
      },
      { id: "sessions", bindings: [{ worker: "jobs", version: "v1", binding: "SESSIONS" }] },
    ],
  });
  assert.deepEqual(proxyCalls, []);
});

test("kv key list pages through the redis-proxy list route", async () => {
  reset();
  proxyReply = () => Response.json({
    keys: [{ name: "user:1" }, { name: "user:2" }],
    list_complete: false,
    cursor: "wdl2:abc",
  });

  await assertJsonResponse(await call("/ns/demo/kv/cache/keys?prefix=user%3A&limit=5000"), 200, {
    namespace: "demo",
    kvNamespace: "cache",
    keys: [{ name: "user:1" }, { name: "user:2" }],
    cursor: "wdl2:abc",
  });
  assert.equal(proxyCalls.length, 1);
  assert.equal(proxyCalls[0].url.pathname, "/kv/list");
  assert.equal(proxyCalls[0].auth, "mesh-token");
  assert.deepEqual(Object.fromEntries(proxyCalls[0].url.searchParams), {
    ns: "demo", id: "cache", limit: "1000", prefix: "user:",
  });

  proxyReply = () => Response.json({ keys: [], list_complete: true });
  const last = await readJsonResponse(await call("/ns/demo/kv/cache/keys?cursor=wdl2%3Aabc"), 200);
  assert.equal(last.cursor, null);
  assert.equal(proxyCalls[1].url.searchParams.get("cursor"), "wdl2:abc");
  assert.equal(proxyCalls[1].url.searchParams.get("limit"), "100");
});

test("kv key list maps a rejected cursor and validates local inputs", async () => {
  reset();
  proxyReply = () => Response.json({ error: "bad_request", message: "invalid KV list cursor" }, { status: 400 });
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/keys?cursor=nope"), 400)).error, "invalid_cursor");

  proxyCalls = [];
  for (const [path, error] of [
    ["/ns/demo/kv/Cache/keys", "invalid_kv_namespace"],
    ["/ns/demo/kv/cache/keys?limit=0", "invalid_limit"],
    [`/ns/demo/kv/cache/keys?prefix=${"a".repeat(513)}`, "invalid_prefix"],
  ]) {
    assert.equal((await readJsonResponse(await call(path), 400)).error, error);
  }
  assert.deepEqual(proxyCalls, []);
});

test("kv value read returns bytes and ASCII metadata from redis-proxy", async () => {
  reset();
  const value = new Uint8Array([0, 1, 2, 255]);
  proxyReply = () => Response.json({
    value_b64: Buffer.from(value).toString("base64"),
    metadata: { owner: "zoë", n: 1 },
  });

  const response = await call("/ns/demo/kv/cache/value?key=a%2Fb%20c");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const header = /** @type {string} */ (response.headers.get("x-wdl-kv-metadata"));
  assert.match(header, /^[\x20-\x7e]+$/);
  assert.deepEqual(JSON.parse(header), { owner: "zoë", n: 1 });
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), value);
  assert.equal(proxyCalls[0].url.pathname, "/kv/get-with-metadata");
  assert.deepEqual(Object.fromEntries(proxyCalls[0].url.searchParams), {
    ns: "demo", id: "cache", key: "a/b c",
  });

  proxyReply = () => Response.json({ value_b64: "", metadata: null });
  const empty = await call("/ns/demo/kv/cache/value?key=k/with/slashes");
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("x-wdl-kv-metadata"), null);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
  assert.equal(proxyCalls[1].url.searchParams.get("key"), "k/with/slashes");
});

test("kv value read reports a missing key as 404", async () => {
  reset();
  proxyReply = () => Response.json({ value_b64: null, metadata: null });
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/value?key=missing"), 404)).error, "kv_key_not_found");
});

test("kv reads fail as 502 on backend errors and malformed replies", async () => {
  for (const reply of [
    () => new Response("boom", { status: 500 }),
    () => new Response("not json"),
    () => Response.json({ value_b64: 7 }),
  ]) {
    reset();
    proxyReply = reply;
    assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/value?key=k"), 502)).error, "kv_backend_error");
  }
  reset();
  proxyReply = () => Response.json({ keys: [{ id: 1 }], list_complete: true });
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/keys"), 502)).error, "kv_backend_error");
});

test("kv reads require a configured redis-proxy and reject bad keys", async () => {
  reset();
  assert.equal(
    (await readJsonResponse(await call("/ns/demo/kv/cache/value?key=k", { env: {} }), 503)).error,
    "kv_unavailable"
  );
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/value"), 400)).error, "invalid_key");
  assert.equal(
    (await readJsonResponse(await call(`/ns/demo/kv/cache/value?key=${"k".repeat(513)}`), 400)).error,
    "invalid_key"
  );
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/other"), 404)).error, "not_found");
  assert.equal((await readJsonResponse(await call("/ns/demo/kv/cache/keys/k"), 404)).error, "not_found");
  assert.equal((await readJsonResponse(await call("/ns/demo/kv", { method: "PUT" }), 405)).error, "method_not_allowed");
  assert.deepEqual(proxyCalls, []);
});
