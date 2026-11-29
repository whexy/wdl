import assert from "node:assert/strict";
import { test } from "node:test";

import { loadControlLib } from "../helpers/load-control-lib.js";
import { doProtocolDataUrl, loadDoProtocol } from "../helpers/load-do-protocol.js";
import {
  importRepositoryModule,
  importSpecifierReplacements,
  moduleDataUrl,
} from "../helpers/load-shared-module.js";

const PROTOCOL_URL = doProtocolDataUrl();
const { shardForObjectName } = await loadDoProtocol();

const redisUrl = moduleDataUrl(`
export function createRedisClient() {
  return { sAdd() {} };
}
`);

const {
  objectRegistryMember,
  parseObjectRegistryMember,
} = await importRepositoryModule("do-runtime/object-registry.js", importSpecifierReplacements({
  "do-runtime-protocol": PROTOCOL_URL,
  "do-runtime-redis": redisUrl,
}));

test("DO object registry members include the object shard", () => {
  const member = objectRegistryMember({ className: "Room", objectName: "room-a" });

  assert.equal(member, `Room:room-a:${shardForObjectName("room-a")}`);
  assert.deepEqual(parseObjectRegistryMember(member), {
    className: "Room",
    objectName: "room-a",
    shard: shardForObjectName("room-a"),
  });
});

test("DO object registry parser rejects malformed members", () => {
  assert.equal(parseObjectRegistryMember("Room:room-a"), null);
  assert.equal(parseObjectRegistryMember("Room:room-a:not-a-shard"), null);
  assert.equal(parseObjectRegistryMember("Room:room-a:16"), null);
});

test("Control's registry reader decodes the members do-runtime writes", async () => {
  const { controlLib } = await loadControlLib();
  for (const objectName of ["room-a", "名字:with:colons", "%41 spaced"]) {
    const member = objectRegistryMember({ className: "Room", objectName });
    assert.deepEqual(
      controlLib.parseDoObjectRegistryMember(member),
      parseObjectRegistryMember(member)
    );
  }
  for (const malformed of ["Room:room-a", "Room:room-a:16", "Room:room-a:01", "Room:%E0%A4:3"]) {
    assert.equal(controlLib.parseDoObjectRegistryMember(malformed), null);
  }
});
