import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createControlHandlerState,
  importControlHandler,
  installControlHandlerState,
} from "../helpers/control-handler-harness.js";
import { compileControlGraph } from "../helpers/load-control-lib.js";
import { repositoryFileUrl } from "../helpers/load-shared-module.js";
import { createFakeRedis, sharedRedisStubUrl } from "../helpers/mocks/fake-redis.js";
import { assertJsonResponse, readJsonResponse } from "../helpers/response-json.js";

const GLOBAL = "__versionsReadHandlerState";
const handlerState = installControlHandlerState(GLOBAL, createControlHandlerState());
const { libUrl, lifecycleIndexesUrl, workerContractUrl } = await compileControlGraph();

const { handle } = await importControlHandler("control/handlers/versions.js", {
  globalName: GLOBAL,
  extraSharedSource: `
export async function acquireDeleteLock() { throw new Error("unexpected delete"); }
export async function releaseDeleteLock() {}
export async function renewDeleteLock() { return true; }
export function deleteLockExpiredDetails() { return {}; }
export async function assertWorkflowDeleteAllowed() {}
export function buildS3CleanupTaskId() { return "s3cleanup:test"; }
`,
  replacements: {
    "control-lib": libUrl,
    "control-lifecycle-indexes": lifecycleIndexesUrl,
    "shared-worker-contract": workerContractUrl,
    "shared-secret-keys": repositoryFileUrl("shared/secret-keys.js"),
    "shared-redis": sharedRedisStubUrl(),
    "shared-assets-manifest": repositoryFileUrl("shared/assets-manifest.js"),
  },
});

const BUNDLE = "worker:demo:api:v:2";
const ASSETS_PREFIX = "assets/demo/api/0123456789abcdef0123456789ab/";

/** @param {Record<string, unknown>} meta @param {Record<string, string>} [extraFields] */
function seed(meta, extraFields = {}) {
  const redis = createFakeRedis();
  redis.hashes.set("routes:demo", { api: "v2" });
  redis.zsets.set("worker-versions:demo:api", new Map([["v1", 1], ["v2", 2]]));
  redis.hashes.set(BUNDLE, {
    "worker.js": "export default {}",
    __meta__: JSON.stringify(meta),
    ...extraFields,
  });
  handlerState.redis = redis;
  return redis;
}

/** @param {string} version */
function readVersion(version) {
  return handle({ method: "GET", ns: "demo", name: "api", subPath: [version], requestId: "rid-v" });
}

test("version read returns the parsed configuration without module bytes", async () => {
  seed({
    mainModule: "worker.js",
    modules: { "worker.js": { type: "module" }, "data.bin": { type: "data" } },
    compatibilityDate: "2026-04-24",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      CACHE: { type: "kv", id: "cache" },
      COUNTER: { type: "do", className: "Counter", doStorageId: "dos_1" },
    },
    vars: { GREETING: "hello" },
    routes: [{ pattern: "api.example.com/*" }],
    workersDev: false,
    crons: [{ id: "c1", cron: "*/5 * * * *" }],
    queueConsumers: [{ queue: "jobs" }],
    durableObjectRollout: "restart",
    exports: [{ entrypoint: "default", allowedCallers: ["*"] }],
    assets: { token: "0123456789abcdef0123456789ab", prefix: ASSETS_PREFIX },
  }, {
    __assets__: JSON.stringify({
      prefix: ASSETS_PREFIX,
      files: {
        "index.html": { contentType: "text/html", etag: "a".repeat(32), size: 120 },
        "app.js": { contentType: "text/javascript", etag: "b".repeat(32), size: 3000 },
      },
    }),
  });

  await assertJsonResponse(await readVersion("v2"), 200, {
    namespace: "demo",
    name: "api",
    version: "v2",
    active: true,
    mainModule: "worker.js",
    modules: { "worker.js": "module", "data.bin": "data" },
    compatibilityDate: "2026-04-24",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      CACHE: { type: "kv", id: "cache" },
      COUNTER: { type: "do", className: "Counter", doStorageId: "dos_1" },
    },
    vars: { GREETING: "hello" },
    routes: [{ pattern: "api.example.com/*" }],
    workersDev: false,
    crons: [{ id: "c1", cron: "*/5 * * * *" }],
    queueConsumers: [{ queue: "jobs" }],
    sessionPolicy: "restart",
    exports: [{ entrypoint: "default", allowedCallers: ["*"] }],
    workflows: [],
    assets: { fileCount: 2, totalBytes: 3120 },
  });
});

test("version read defaults absent optional metadata", async () => {
  seed({ mainModule: "worker.js", modules: { "worker.js": { type: "module" } } });
  const redis = /** @type {ReturnType<typeof createFakeRedis>} */ (handlerState.redis);
  redis.hashes.set("routes:demo", { api: "v1" });

  await assertJsonResponse(await readVersion("v2"), 200, {
    namespace: "demo",
    name: "api",
    version: "v2",
    active: false,
    mainModule: "worker.js",
    modules: { "worker.js": "module" },
    compatibilityDate: null,
    compatibilityFlags: [],
    bindings: {},
    vars: {},
    routes: [],
    workersDev: true,
    crons: [],
    queueConsumers: [],
    sessionPolicy: "preserve",
    exports: [],
    workflows: [],
    assets: null,
  });
});

test("version read 404s a version outside the retained index", async () => {
  seed({ mainModule: "worker.js", modules: {} });
  const body = await readJsonResponse(await readVersion("v9"), 404);
  assert.equal(body.error, "version_not_found");
  assert.equal(body.version, "v9");
});

test("version read 404s when the bundle disappears with its index member", async () => {
  const redis = seed({ mainModule: "worker.js", modules: {} });
  redis.hashes.delete(BUNDLE);
  const hMGet = redis.hMGet.bind(redis);
  redis.hMGet = async (key, fields) => {
    const result = await hMGet(key, fields);
    redis.zsets.get("worker-versions:demo:api")?.delete("v2");
    return result;
  };

  const body = await readJsonResponse(await readVersion("v2"), 404);
  assert.equal(body.error, "version_not_found");
});

test("version read fails closed on corrupt persisted metadata", async () => {
  for (const [meta, extra] of /** @type {Array<[unknown, Record<string, string>]>} */ ([
    [null, {}],
    [{ mainModule: "worker.js", modules: { "worker.js": "module" } }, {}],
    [{ mainModule: "worker.js", modules: {}, routes: {} }, {}],
    [{ mainModule: "worker.js", modules: {}, sessionPolicy: "sometimes" }, {}],
    [{ mainModule: "worker.js", modules: {} }, { __assets__: "{\"prefix\":\"assets/other/api/x/\",\"files\":{}}" }],
  ])) {
    const redis = seed({});
    const bundle = /** @type {Record<string, string>} */ (redis.hashes.get(BUNDLE));
    if (meta === null) delete bundle.__meta__;
    else bundle.__meta__ = JSON.stringify(meta);
    Object.assign(bundle, extra);

    const body = await readJsonResponse(await readVersion("v2"), 500);
    assert.equal(body.error, "corrupt_meta");
  }
});

test("version read rejects malformed version tags", async () => {
  seed({ mainModule: "worker.js", modules: {} });
  const body = await readJsonResponse(await readVersion("2"), 400);
  assert.equal(body.error, "invalid_version");
});
