import { test } from "node:test";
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
  repositoryModuleDataUrl,
} from "../helpers/load-shared-module.js";
import { createFakeRedis, createFakeRedisState } from "../helpers/mocks/fake-redis.js";
import { assertJsonResponse, readJsonResponse } from "../helpers/response-json.js";

const GLOBAL = "__queuesHandlerState";
const handlerState = installControlHandlerState(GLOBAL, createControlHandlerState({ logs: [] }));
const { libUrl, workerContractUrl, sharedNsUrl, sharedQueueKeysUrl } = await compileControlGraph();
const activeBundlesUrl = repositoryModuleDataUrl("control/active-bundles.js", importSpecifierReplacements({
  "control-shared": controlSharedHarnessUrl(GLOBAL),
  "control-lib": libUrl,
  "shared-worker-contract": workerContractUrl,
}));
const { handle } = await importControlHandler("control/handlers/queues.js", {
  globalName: GLOBAL,
  replacements: {
    "control-active-bundles": activeBundlesUrl,
    "shared-ns-pattern": sharedNsUrl,
    "shared-queue-keys": sharedQueueKeysUrl,
  },
});

const encoder = new TextEncoder();

/** @param {Record<string, unknown>} meta */
function bundleMeta(meta) {
  return { __meta__: JSON.stringify({ mainModule: "worker.js", ...meta }) };
}

/**
 * @param {Record<string, [number, Array<[string, number, number, number, string]>, number, number, number]>} [streams]
 */
function seed(streams = {}) {
  const redis = createFakeRedis();
  redis.hashes.set("routes:demo", { api: "v3", worker: "v1" });
  redis.hashes.set("worker:demo:api:v:3", bundleMeta({
    bindings: {
      JOBS: { type: "queue", id: "jobs" },
      CACHE: { type: "kv", id: "cache" },
    },
  }));
  redis.hashes.set("worker:demo:worker:v:1", bundleMeta({
    bindings: { EVENTS: { type: "queue", id: "events", deliveryDelaySeconds: 5 } },
    queueConsumers: [{
      queue: "jobs",
      maxBatchSize: 10,
      maxBatchTimeoutMs: 5000,
      maxRetries: 3,
      deadLetterQueue: "jobs-failed",
    }],
  }));
  /** @type {Array<{ keys: string[] }>} */
  const evals = [];
  const dataRedis = createFakeRedis(createFakeRedisState(), {
    eval(_script, keys) {
      evals.push({ keys });
      const rows = [];
      for (let index = 0; index < keys.length; index += 4) {
        const [messages, groups, delayed, deadLetter, orphaned] =
          streams[keys[index]] ?? [0, [], 0, 0, 0];
        rows.push([
          messages,
          groups.map(([name, consumers, pending, lag, lastId]) =>
            [encoder.encode(name), consumers, pending, lag, encoder.encode(lastId)]),
          delayed,
          deadLetter,
          orphaned,
        ]);
      }
      return rows;
    },
  });
  handlerState.redis = redis;
  handlerState.dataRedis = dataRedis;
  handlerState.logs.length = 0;
  return { redis, evals };
}

test("queues joins active producer and consumer declarations with stream state", async () => {
  const { evals } = seed({
    "queue:demo:jobs:s": [12, [["wdl-scheduler", 1, 2, 10, "1700000000000-0"]], 3, 1, 0],
    "queue:demo:jobs-failed:s": [0, [["wdl-scheduler", 0, 0, -1, "0-0"]], 0, 4, 0],
  });

  await assertJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 200, {
    namespace: "demo",
    queues: [
      {
        name: "events",
        producers: [{ worker: "worker", version: "v1", binding: "EVENTS" }],
        consumers: [],
        messages: 0,
        groups: [],
        delayed: 0,
        deadLetter: 0,
        orphaned: 0,
      },
      {
        name: "jobs",
        producers: [{ worker: "api", version: "v3", binding: "JOBS" }],
        consumers: [{
          worker: "worker",
          version: "v1",
          maxBatchSize: 10,
          maxBatchTimeoutMs: 5000,
          maxRetries: 3,
          deadLetterQueue: "jobs-failed",
        }],
        messages: 12,
        groups: [{
          name: "wdl-scheduler",
          consumers: 1,
          pending: 2,
          lag: 10,
          lastDeliveredId: "1700000000000-0",
        }],
        delayed: 3,
        deadLetter: 1,
        orphaned: 0,
      },
      {
        name: "jobs-failed",
        producers: [],
        consumers: [],
        messages: 0,
        groups: [{
          name: "wdl-scheduler",
          consumers: 0,
          pending: 0,
          lag: null,
          lastDeliveredId: "0-0",
        }],
        delayed: 0,
        deadLetter: 4,
        orphaned: 0,
      },
    ],
  });
  assert.deepEqual(evals, [{
    keys: [
      "queue:demo:events:s", "queue-delayed:demo:events", "queue:demo:events:dlq", "queue-orphaned:demo:events",
      "queue:demo:jobs:s", "queue-delayed:demo:jobs", "queue:demo:jobs:dlq", "queue-orphaned:demo:jobs",
      "queue:demo:jobs-failed:s", "queue-delayed:demo:jobs-failed", "queue:demo:jobs-failed:dlq",
      "queue-orphaned:demo:jobs-failed",
    ],
  }]);
  assert.deepEqual(handlerState.logs, [{
    level: "info",
    event: "queues_listed",
    fields: { request_id: "rid-q", namespace: "demo", count: 3 },
  }]);
});

test("queues returns an empty list without touching the data plane", async () => {
  const { redis, evals } = seed();
  redis.hashes.delete("routes:demo");
  await assertJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 200, {
    namespace: "demo",
    queues: [],
  });
  assert.deepEqual(evals, []);
});

test("queues fails closed on corrupt active metadata", async () => {
  for (const meta of [
    { bindings: { JOBS: { type: "queue", id: "bad:queue" } } },
    { queueConsumers: {} },
    { queueConsumers: [{ queue: "jobs", deadLetterQueue: 7 }] },
  ]) {
    const { redis } = seed();
    redis.hashes.set("worker:demo:api:v:3", bundleMeta(meta));
    const body = await readJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 500);
    assert.equal(body.error, "corrupt_meta");
  }
});

test("queues reports a route that moved during the metadata read", async () => {
  const { redis } = seed();
  redis.hashes.delete("worker:demo:api:v:3");
  const hGet = redis.hGet.bind(redis);
  redis.hGet = async (key, field) => {
    if (key === "routes:demo" && field === "api") return "v4";
    return await hGet(key, field);
  };
  const body = await readJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 503);
  assert.equal(body.error, "active_bundles_changed");

  redis.hGet = hGet;
  assert.equal(
    (await readJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 500)).error,
    "corrupt_meta"
  );
});

test("queues refuses namespaces past the active-worker cap", async () => {
  const { redis, evals } = seed();
  /** @type {Record<string, string>} */
  const routes = {};
  for (let index = 0; index <= 1000; index += 1) routes[`w${index}`] = "v1";
  redis.hashes.set("routes:demo", routes);
  const body = await readJsonResponse(await handle({ method: "GET", ns: "demo", requestId: "rid-q" }), 503);
  assert.equal(body.error, "active_worker_limit_exceeded");
  assert.equal(redis.commands.some(([command]) => command === "hGetMany"), false);
  assert.deepEqual(evals, []);
});

test("queues rejects non-GET methods", async () => {
  seed();
  const body = await readJsonResponse(await handle({ method: "POST", ns: "demo", requestId: "rid-q" }), 405);
  assert.equal(body.error, "method_not_allowed");
});
