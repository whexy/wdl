import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createControlHandlerState,
  importControlHandler,
  installControlHandlerState,
} from "../helpers/control-handler-harness.js";
import { compileControlGraph } from "../helpers/load-control-lib.js";
import { createFakeRedis } from "../helpers/mocks/fake-redis.js";
import { assertJsonResponse, readJsonResponse } from "../helpers/response-json.js";

const GLOBAL = "__durableObjectsHandlerState";
const handlerState = installControlHandlerState(GLOBAL, createControlHandlerState({ logs: [] }));
const { libUrl, workerContractUrl } = await compileControlGraph();
const { handle } = await importControlHandler("control/handlers/durable-objects.js", {
  globalName: GLOBAL,
  replacements: {
    "control-lib": libUrl,
    "shared-worker-contract": workerContractUrl,
  },
});

const REGISTRY = "do:objects:dos_abc";

function seed() {
  const redis = createFakeRedis();
  redis.hashes.set("routes:demo", { api: "v2" });
  redis.strings.set("worker:do-storage:demo:api", "dos_abc");
  redis.hashes.set("worker:demo:api:v:2", {
    __meta__: JSON.stringify({
      mainModule: "worker.js",
      bindings: {
        ROOMS: { type: "do", className: "Room", doStorageId: "dos_abc" },
        CACHE: { type: "kv", id: "cache" },
        COUNTERS: { type: "do", className: "Counter", doStorageId: "dos_abc" },
      },
    }),
  });
  redis.sets.set(REGISTRY, new Set([
    "Room:lobby:3",
    "Counter:c%3A1:7",
    "Room:a:0",
    "garbage",
  ]));
  handlerState.redis = redis;
  handlerState.logs.length = 0;
  return redis;
}

/** @param {string} [query] @param {string} [method] */
function list(query = "", method = "GET") {
  return handle({
    method,
    url: new URL(`https://ctl.example/ns/demo/worker/api/durable-objects${query}`),
    ns: "demo",
    name: "api",
    requestId: "rid-do",
  });
}

test("durable-objects lists classes, the registry count, and one object page", async () => {
  seed();
  await assertJsonResponse(await list(), 200, {
    namespace: "demo",
    name: "api",
    activeVersion: "v2",
    storageId: "dos_abc",
    classes: [
      { binding: "COUNTERS", className: "Counter" },
      { binding: "ROOMS", className: "Room" },
    ],
    objectCount: 4,
    objects: [
      { className: "Counter", objectName: "c:1", shard: 7 },
      { className: "Room", objectName: "a", shard: 0 },
      { className: "Room", objectName: "lobby", shard: 3 },
    ],
    malformedObjects: 1,
    cursor: null,
  });
  assert.deepEqual(handlerState.logs, [{
    level: "info",
    event: "durable_objects_listed",
    fields: { request_id: "rid-do", namespace: "demo", worker: "api", count: 3 },
  }]);
});

test("durable-objects pages the registry with the returned cursor", async () => {
  const redis = seed();
  const first = await readJsonResponse(await list("?limit=2"), 200);
  assert.equal(first.cursor, "2");
  assert.equal(first.objects.length + first.malformedObjects, 2);
  const second = await readJsonResponse(await list(`?limit=2&cursor=${first.cursor}`), 200);
  assert.equal(second.cursor, null);
  assert.deepEqual(
    redis.commands.filter(([command]) => command === "sCardAndSScan"),
    [["sCardAndSScan", REGISTRY, "0", 2], ["sCardAndSScan", REGISTRY, "2", 2]]
  );
});

test("durable-objects clamps oversized limits and rejects malformed paging", async () => {
  const redis = seed();
  await readJsonResponse(await list("?limit=50000"), 200);
  assert.deepEqual(redis.commands.find(([command]) => command === "sCardAndSScan"), [
    "sCardAndSScan", REGISTRY, "0", 1000,
  ]);
  for (const [query, error] of [
    ["?limit=0", "invalid_limit"],
    ["?limit=ten", "invalid_limit"],
    ["?cursor=-1", "invalid_cursor"],
    ["?cursor=abc", "invalid_cursor"],
    ["?cursor=18446744073709551616", "invalid_cursor"],
  ]) {
    const body = await readJsonResponse(await list(query), 400);
    assert.equal(body.error, error);
  }
});

test("durable-objects reports a worker without storage or an active version", async () => {
  const redis = createFakeRedis();
  handlerState.redis = redis;
  await assertJsonResponse(await list(), 200, {
    namespace: "demo",
    name: "api",
    activeVersion: null,
    storageId: null,
    classes: [],
    objectCount: 0,
    objects: [],
    malformedObjects: 0,
    cursor: null,
  });
  assert.equal(redis.commands.some(([command]) => command === "sCardAndSScan"), false);
});

test("durable-objects fails closed on corrupt active metadata", async () => {
  const redis = seed();
  redis.hashes.set("worker:demo:api:v:2", { __meta__: "{" });
  assert.equal((await readJsonResponse(await list(), 500)).error, "corrupt_meta");

  redis.hashes.set("worker:demo:api:v:2", {
    __meta__: JSON.stringify({ bindings: { ROOMS: { type: "do" } } }),
  });
  assert.equal((await readJsonResponse(await list(), 500)).error, "corrupt_meta");
});

test("durable-objects reports a route that moves between its reads as changed", async () => {
  const redis = seed();
  redis.hashes.delete("worker:demo:api:v:2");
  const originalHGet = redis.hGet.bind(redis);
  redis.hGet = async (key, field) => {
    if (key === "routes:demo") redis.hashes.set("routes:demo", { api: "v3" });
    return originalHGet(key, field);
  };
  assert.equal((await readJsonResponse(await list(), 503)).error, "active_bundles_changed");

  redis.hGet = originalHGet;
  redis.hashes.set("routes:demo", { api: "v2" });
  assert.equal((await readJsonResponse(await list(), 500)).error, "corrupt_meta");
});

test("durable-objects rejects non-GET methods", async () => {
  seed();
  assert.equal((await readJsonResponse(await list("", "POST"), 405)).error, "method_not_allowed");
});
