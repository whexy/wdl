import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createControlHandlerState,
  controlSharedHarnessUrl,
  installControlHandlerState,
} from "../helpers/control-handler-harness.js";
import {
  applyModuleReplacements,
  moduleDataUrl,
  readRepositoryFile,
  repositoryFileUrl,
  repositoryModuleDataUrl,
} from "../helpers/load-shared-module.js";
import { compileControlGraph } from "../helpers/load-control-lib.js";
import { createFakeRedis } from "../helpers/mocks/fake-redis.js";
import { assertJsonResponse, readJsonResponse } from "../helpers/response-json.js";

const GLOBAL = "__namespacesHandlerState";
const handlerState = installControlHandlerState(
  GLOBAL,
  createControlHandlerState({ redis: createFakeRedis(), logs: [] })
);
const controlSharedUrl = controlSharedHarnessUrl(GLOBAL);
const { libUrl: controlLibUrl, workerContractUrl } = await compileControlGraph();
const nsPatternUrl = repositoryFileUrl("shared/ns-pattern.js");
const aiContractUrl = repositoryModuleDataUrl("shared/ai-contract.js", [
  [/from "shared-ns-pattern";/, `from ${JSON.stringify(nsPatternUrl)};`],
  [/from "shared-utf8";/, `from ${JSON.stringify(repositoryFileUrl("shared/utf8.js"))};`],
]);

const src = applyModuleReplacements(readRepositoryFile("control/handlers/namespaces.js"), [
  [/from "control-shared";/, `from ${JSON.stringify(controlSharedUrl)};`],
  [/from "control-lib";/, `from ${JSON.stringify(controlLibUrl)};`],
  [/from "shared-ai-contract";/, `from ${JSON.stringify(aiContractUrl)};`],
  [/from "shared-secret-keys";/, `from ${JSON.stringify(repositoryFileUrl("shared/secret-keys.js"))};`],
  [/from "shared-worker-contract";/, `from ${JSON.stringify(workerContractUrl)};`],
]);
const { handle } = await import(moduleDataUrl(src));

function resetRedis() {
  const redis = createFakeRedis();
  handlerState.redis = redis;
  handlerState.logs.length = 0;
  return redis;
}

test("namespaces handler unions every namespace-owned family and counts each", async () => {
  const redis = resetRedis();
  redis.sets.set("workers:demo", new Set(["api", "web"]));
  redis.hashes.set("routes:demo", { api: "v3" });
  redis.hashes.set("secrets:demo", { SHARED: "WDL-ENC:x" });
  redis.sets.set("hosts:demo", new Set(["demo.example.com"]));
  // A namespace with only worker-level secrets is still found via workers:<ns>;
  // one with only data resources is found by those families alone.
  redis.hashes.set("secrets:solo:job", { TOKEN: "WDL-ENC:y" });
  redis.sets.set("workers:solo", new Set(["job"]));
  redis.sets.set("d1:databases:data-only", new Set(["db1", "db2"]));
  redis.hashes.set("ai:providers:__platform__", { openai: "{}" });
  redis.hashes.set("secrets:only-secrets", { K: "WDL-ENC:z" });
  // Keys outside the namespace grammar are not namespaces.
  redis.sets.set("hosts:Bad_NS", new Set(["x.example.com"]));
  // Look-alike prefixes belong to other families.
  redis.sets.set("host-declarations:demo.example.com", new Set(["demo"]));
  redis.sets.set("d1:database-tombstones:ghost", new Set(["db"]));

  const response = await handle({ method: "GET", requestId: "rid-ns" });

  const zero = {
    workers: 0, hosts: 0, d1Databases: 0,
    activeWorkers: 0, namespaceSecrets: 0, aiProviders: 0,
  };
  await assertJsonResponse(response, 200, {
    namespaces: [
      { ...zero, name: "__platform__", aiProviders: 1 },
      { ...zero, name: "data-only", d1Databases: 2 },
      { ...zero, name: "demo", workers: 2, hosts: 1, activeWorkers: 1, namespaceSecrets: 1 },
      { ...zero, name: "only-secrets", namespaceSecrets: 1 },
      { ...zero, name: "solo", workers: 1 },
    ],
  });
  assert.deepEqual(handlerState.logs, [{
    level: "info",
    event: "namespaces_listed",
    fields: { request_id: "rid-ns", count: 5 },
  }]);
});

test("namespaces handler returns an empty list for an empty control store", async () => {
  resetRedis();
  await assertJsonResponse(await handle({ method: "GET", requestId: "rid-empty" }), 200, {
    namespaces: [],
  });
});

test("namespaces handler refuses to enumerate past its key budget", async () => {
  const redis = resetRedis();
  for (let i = 0; i <= 10_000; i += 1) redis.sets.set(`workers:ns-${i}`, new Set(["w"]));

  const response = await handle({ method: "GET", requestId: "rid-big" });

  const body = await readJsonResponse(response, 503);
  assert.equal(body.error, "namespace_scan_limit_exceeded");
  assert.equal(
    redis.commands.some(([command]) => command === "sCardManyAndHLenMany"),
    false
  );
});

test("namespaces handler rejects non-GET methods", async () => {
  resetRedis();
  const body = await readJsonResponse(await handle({ method: "POST", requestId: "rid-post" }), 405);
  assert.equal(body.error, "method_not_allowed");
});
