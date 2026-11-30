import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adminFetch,
  delay,
  deployAndPromote,
  encodeClientCloseFrame,
  gatewayFetch,
  readOneServerCloseFrame,
  recreateDoSingleRuntime,
  restartDoSingleRuntime,
  uniqueNs,
  setupIntegrationSuite,
  responseJson,
  waitUntil,
  wsHandshake,
} from "./helpers/index.js";
import {
  DO_WORKER,
  doVersionWorker,
  redisGetDoStorageId,
} from "./helpers/durable-objects.js";
import { redisKeys, redisSMembers } from "./helpers/redis.js";

setupIntegrationSuite();

test("Durable Object SQLite storage survives do-runtime restart while memory resets", async () => {
  const ns = uniqueNs("do-restart");
  await deployAndPromote(ns, "counter", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_WORKER },
    bindings: {
      COUNTER: { type: "do", className: "Counter" },
    },
  });

  const before = await gatewayFetch(ns, "/counter?name=alice");
  const beforeText = await before.text();
  assert.equal(before.status, 200, beforeText);
  assert.deepEqual(responseJson({ body: beforeText }), {
    objectId: "alice",
    memory: 1,
    storage: 1,
    body: "from-worker",
  });

  await restartDoSingleRuntime();

  const after = await gatewayFetch(ns, "/counter?name=alice");
  const afterText = await after.text();
  assert.equal(after.status, 200, afterText);
  assert.deepEqual(responseJson({ body: afterText }), {
    objectId: "alice",
    memory: 1,
    storage: 2,
    body: "from-worker",
  });
});

test("default session policy preserves the loaded class until host actor restart", async () => {
  const ns = uniqueNs("do-version");
  await deployAndPromote(ns, "versioned", {
    mainModule: "worker.js",
    modules: { "worker.js": doVersionWorker("v1") },
    bindings: {
      VERSIONED: { type: "do", className: "Versioned" },
    },
  });

  const first = await gatewayFetch(ns, "/versioned");
  const firstText = await first.text();
  assert.equal(first.status, 200, firstText);
  assert.deepEqual(responseJson({ body: firstText }), { label: "v1", memory: 1, storage: 1 });

  await deployAndPromote(ns, "versioned", {
    mainModule: "worker.js",
    modules: { "worker.js": doVersionWorker("v2") },
    bindings: {
      VERSIONED: { type: "do", className: "Versioned" },
    },
  });

  const stillLoaded = await gatewayFetch(ns, "/versioned");
  const stillLoadedText = await stillLoaded.text();
  assert.equal(stillLoaded.status, 200, stillLoadedText);
  assert.deepEqual(responseJson({ body: stillLoadedText }), { label: "v1", memory: 2, storage: 2 });

  await recreateDoSingleRuntime();
  const afterRestart = await gatewayFetch(ns, "/versioned");
  const afterRestartText = await afterRestart.text();
  assert.equal(afterRestart.status, 200, afterRestartText);
  assert.deepEqual(responseJson({ body: afterRestartText }), { label: "v2", memory: 1, storage: 3 });
});

test("a restart session policy replaces the loaded Durable Object class and preserves SQLite", async () => {
  const ns = uniqueNs("do-session-restart");
  await deployAndPromote(ns, "versioned", {
    mainModule: "worker.js",
    modules: { "worker.js": doVersionWorker("v1") },
    bindings: {
      VERSIONED: { type: "do", className: "Versioned" },
    },
  });

  const first = await gatewayFetch(ns, "/versioned");
  const firstText = await first.text();
  assert.equal(first.status, 200, firstText);
  assert.deepEqual(responseJson({ body: firstText }), { label: "v1", memory: 1, storage: 1 });

  await deployAndPromote(ns, "versioned", {
    mainModule: "worker.js",
    modules: { "worker.js": doVersionWorker("v2") },
    bindings: {
      VERSIONED: { type: "do", className: "Versioned" },
    },
    sessionPolicy: "restart",
  });

  const restarted = await gatewayFetch(ns, "/versioned");
  const restartedText = await restarted.text();
  assert.equal(restarted.status, 200, restartedText);
  assert.deepEqual(responseJson({ body: restartedText }), { label: "v2", memory: 1, storage: 2 });
});

test("worker delete soft-deletes registered Durable Object SQLite storage", async () => {
  const ns = uniqueNs("do-storage-delete");
  await deployAndPromote(ns, "counter", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_WORKER },
    bindings: {
      COUNTER: { type: "do", className: "Counter" },
    },
  });

  const objectNames = Array.from({ length: 10 }, (_, index) => `room-${index}`);
  for (const name of objectNames) {
    const response = await gatewayFetch(ns, `/counter?name=${name}`);
    assert.equal(response.status, 200, await response.text());
  }
  const second = await gatewayFetch(ns, "/counter?name=room-0");
  const secondJson = responseJson({ body: await second.text() });
  assert.equal(second.status, 200);
  assert.equal(secondJson.storage, 2);
  const firstStorageId = redisGetDoStorageId(ns, "counter");
  assert.match(firstStorageId, /^do_[a-f0-9]{32}$/);
  assert.notDeepEqual(redisKeys(`do:objects:${firstStorageId}`), []);

  const deleted = await adminFetch(`/ns/${ns}/worker/counter/delete`, { method: "POST" });
  const deletedText = await deleted.text();
  assert.equal(deleted.status, 200, deletedText);
  const deletedJson = responseJson({ body: deletedText });
  assert.deepEqual(deletedJson.durableObjects.storageRetention, {
    retained: true,
    objects: objectNames.length,
    doStorageId: firstStorageId,
  });
  assert.notDeepEqual(redisKeys(`do:objects:${firstStorageId}`), []);

  await recreateDoSingleRuntime();
  await deployAndPromote(ns, "counter", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_WORKER },
    bindings: {
      COUNTER: { type: "do", className: "Counter" },
    },
  });
  const secondStorageId = redisGetDoStorageId(ns, "counter");
  assert.match(secondStorageId, /^do_[a-f0-9]{32}$/);
  assert.notEqual(secondStorageId, firstStorageId);
  const afterRedeploy = await gatewayFetch(ns, "/counter?name=room-0");
  const afterRedeployText = await afterRedeploy.text();
  assert.equal(afterRedeploy.status, 200, afterRedeployText);
  assert.deepEqual(responseJson({ body: afterRedeployText }), {
    objectId: "room-0",
    memory: 1,
    storage: 1,
    body: "from-worker",
  });
  const afterRedeploySecondBatch = await gatewayFetch(ns, "/counter?name=room-9");
  const afterRedeploySecondBatchText = await afterRedeploySecondBatch.text();
  assert.equal(afterRedeploySecondBatch.status, 200, afterRedeploySecondBatchText);
  assert.equal(responseJson({ body: afterRedeploySecondBatchText }).storage, 1);
});

const DO_RETIRE_WORKER = readFileSync(
  new URL("../../test-workers/do-retire/src/index.js", import.meta.url),
  "utf8"
);

/** @param {string} ns @param {string} path */
async function roomStatus(ns, path) {
  const response = await gatewayFetch(ns, path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return responseJson({ body: text });
}

/** @param {string} ns @param {string} name */
function roomRegistered(ns, name) {
  const doStorageId = redisGetDoStorageId(ns, "rooms");
  return redisSMembers(`do:objects:${encodeURIComponent(doStorageId)}`)
    .some((member) => member.startsWith(`Room:${encodeURIComponent(name)}:`));
}

const DO_RETIRE_BINDINGS = {
  ROOM: { type: "do", className: "Room" },
  MEMORY: { type: "do", className: "MemoryCounter" },
};

test("an alarm that empties an idle Durable Object deletes the object", async () => {
  const ns = uniqueNs("do-retire-alarm");
  await deployAndPromote(ns, "rooms", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_RETIRE_WORKER },
    bindings: DO_RETIRE_BINDINGS,
  });

  const written = await roomStatus(ns, "/rooms/write?name=idle&value=kept");
  assert.equal(written.value, "kept");
  assert.equal(roomRegistered(ns, "idle"), true);

  await roomStatus(ns, "/rooms/expire?name=idle");
  await waitUntil("idle object retirement", () => !roomRegistered(ns, "idle"), {
    timeoutMs: 15_000,
    intervalMs: 100,
  });

  const fresh = await roomStatus(ns, "/rooms/status?name=idle");
  assert.equal(fresh.value, null);
  assert.notEqual(fresh.instance, written.instance, "idFromName() reaches a fresh object");
  assert.equal(roomRegistered(ns, "idle"), true);
});

test("deleteAll outside an alarm keeps the Durable Object instance", async () => {
  const ns = uniqueNs("do-retire-keep");
  await deployAndPromote(ns, "rooms", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_RETIRE_WORKER },
    bindings: DO_RETIRE_BINDINGS,
  });

  const first = await roomStatus(ns, "/rooms/reset?name=cleared");
  await delay(500);
  const second = await roomStatus(ns, "/rooms/reset?name=cleared");
  assert.equal(second.instance, first.instance);

  const counted = await roomStatus(ns, "/rooms/memory?name=counter");
  await delay(500);
  const again = await roomStatus(ns, "/rooms/memory?name=counter");
  assert.equal(again.instance, counted.instance, "constructor deleteAll() keeps in-memory state");
  assert.equal(again.hits, counted.hits + 1);
});

test("a hibernated WebSocket keeps an emptied Durable Object until it closes", async () => {
  const ns = uniqueNs("do-retire-socket");
  await deployAndPromote(ns, "rooms", {
    mainModule: "worker.js",
    modules: { "worker.js": DO_RETIRE_WORKER },
    bindings: DO_RETIRE_BINDINGS,
  });

  const { status, socket } = await wsHandshake(ns, "/rooms?name=busy");
  let busyInstance;
  try {
    assert.equal(status, 101);
    const written = await roomStatus(ns, "/rooms/write?name=busy&value=kept");
    busyInstance = written.instance;
    await roomStatus(ns, "/rooms/expire?name=busy&force=1");
    await waitUntil("forced alarm emptied storage", async () => (await roomStatus(ns, "/rooms/status?name=busy")).value === null, {
      timeoutMs: 15_000,
      intervalMs: 100,
    });
    await delay(500);
    const kept = await roomStatus(ns, "/rooms/status?name=busy");
    assert.equal(kept.instance, busyInstance, "an object holding a socket is not deleted");
    assert.equal(kept.sockets, 1);
    assert.equal(roomRegistered(ns, "busy"), true);

    const closed = readOneServerCloseFrame(socket, { timeoutMs: 8000 });
    socket.write(encodeClientCloseFrame(1000, "done"));
    await closed;
  } finally {
    socket.destroy();
  }

  await waitUntil("socket close observed", async () => (await roomStatus(ns, "/rooms/status?name=busy")).sockets === 0, {
    timeoutMs: 8000,
    intervalMs: 100,
  });
  await roomStatus(ns, "/rooms/expire?name=busy");
  await waitUntil("drained object retirement", () => !roomRegistered(ns, "busy"), {
    timeoutMs: 15_000,
    intervalMs: 100,
  });
  const fresh = await roomStatus(ns, "/rooms/status?name=busy");
  assert.notEqual(fresh.instance, busyInstance);
});
