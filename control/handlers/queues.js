import {
  ControlAbort,
  controlAbortResponse,
  jsonError,
  jsonResponse,
  requireControlDataRedis,
  requireControlLog,
  requireControlRedis,
} from "control-shared";
import { activeBundleField, readActiveBundles } from "control-active-bundles";
import { isValidQueueName } from "shared-ns-pattern";
import { queueDelayedKey, queueDlqKey, queueOrphanedKey, queueStreamKey } from "shared-queue-keys";

const MAX_QUEUES = 512;
const STATS_BATCH_SIZE = 64;
const utf8 = new TextDecoder();

// One read-only snapshot per batch. XINFO GROUPS errors on a missing key, so
// it runs only for streams that exist; `lag` is nil when Redis cannot derive
// it and is returned as -1.
const QUEUE_STATS_SCRIPT = `
local out = {}
for i = 1, #KEYS, 4 do
  local groups = {}
  if redis.call("EXISTS", KEYS[i]) == 1 then
    for _, raw in ipairs(redis.call("XINFO", "GROUPS", KEYS[i])) do
      local info = {}
      for j = 1, #raw, 2 do info[raw[j]] = raw[j + 1] end
      local lag = info["lag"]
      if type(lag) ~= "number" then lag = -1 end
      table.insert(groups, { info["name"], info["consumers"], info["pending"], lag, info["last-delivered-id"] })
    end
  end
  table.insert(out, {
    redis.call("XLEN", KEYS[i]),
    groups,
    redis.call("ZCARD", KEYS[i + 1]),
    redis.call("XLEN", KEYS[i + 2]),
    redis.call("XLEN", KEYS[i + 3]),
  })
end
return out
`;

/**
 * @typedef {{ worker: string, version: string, binding: string }} QueueProducer
 * @typedef {{ worker: string, version: string, [setting: string]: unknown }} QueueConsumer
 * @typedef {{ producers: QueueProducer[], consumers: QueueConsumer[] }} QueueDeclarations
 */

/** @param {{ method: string, ns: string, requestId: string }} args */
export async function handle({ method, ns, requestId }) {
  if (method !== "GET") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }
  let declarations;
  try {
    declarations = collectQueueDeclarations(await readActiveBundles(requireControlRedis(), ns));
  } catch (err) {
    if (err instanceof ControlAbort) return controlAbortResponse(err);
    throw err;
  }
  const names = [...declarations.keys()].toSorted();
  if (names.length > MAX_QUEUES) {
    return jsonError(
      503,
      "queue_limit_exceeded",
      `Namespace declares more than ${MAX_QUEUES} queues`
    );
  }

  const dataRedis = requireControlDataRedis();
  const queues = [];
  for (let offset = 0; offset < names.length; offset += STATS_BATCH_SIZE) {
    const batch = names.slice(offset, offset + STATS_BATCH_SIZE);
    const reply = await dataRedis.eval(
      QUEUE_STATS_SCRIPT,
      batch.flatMap((name) => [
        queueStreamKey(ns, name),
        queueDelayedKey(ns, name),
        queueDlqKey(ns, name),
        queueOrphanedKey(ns, name),
      ])
    );
    const stats = decodeQueueStats(reply, batch.length);
    for (const [index, name] of batch.entries()) {
      const declared = /** @type {QueueDeclarations} */ (declarations.get(name));
      queues.push({ name, ...declared, ...stats[index] });
    }
  }

  requireControlLog()("info", "queues_listed", {
    request_id: requestId,
    namespace: ns,
    count: queues.length,
  });
  return jsonResponse(200, { namespace: ns, queues });
}

/**
 * Queue names come from active bundles: producer bindings, consumer entries,
 * and the dead-letter targets those consumers name.
 * @param {import("control-active-bundles").ActiveBundle[]} bundles
 * @returns {Map<string, QueueDeclarations>}
 */
function collectQueueDeclarations(bundles) {
  /** @type {Map<string, QueueDeclarations>} */
  const queues = new Map();
  /** @param {string} name */
  const entry = (name) => {
    let declared = queues.get(name);
    if (!declared) {
      declared = { producers: [], consumers: [] };
      queues.set(name, declared);
    }
    return declared;
  };
  for (const bundle of bundles) {
    const { worker, version } = bundle;
    /** @param {string} field */
    const corrupt = (field) => new ControlAbort(500, "corrupt_meta", {
      message: `Corrupt __meta__ field ${field} for ${worker}/${version}`,
      name: worker,
      version,
      stage: `${field}_shape`,
    });
    const bindings = /** @type {Record<string, unknown>} */ (activeBundleField(bundle, "bindings", "object"));
    for (const [binding, spec] of Object.entries(bindings)) {
      if (!spec || typeof spec !== "object") throw corrupt("bindings");
      const { type, id } = /** @type {{ type?: unknown, id?: unknown }} */ (spec);
      if (type !== "queue") continue;
      if (!isValidQueueName(id)) throw corrupt("bindings");
      entry(/** @type {string} */ (id)).producers.push({ worker, version, binding });
    }
    const consumers = /** @type {unknown[]} */ (activeBundleField(bundle, "queueConsumers", "array"));
    for (const consumer of consumers) {
      if (!consumer || typeof consumer !== "object" || Array.isArray(consumer)) {
        throw corrupt("queueConsumers");
      }
      const { queue, ...settings } = /** @type {Record<string, unknown>} */ (consumer);
      if (!isValidQueueName(queue)) throw corrupt("queueConsumers");
      entry(/** @type {string} */ (queue)).consumers.push({ worker, version, ...settings });
      const deadLetterQueue = settings.deadLetterQueue;
      if (deadLetterQueue !== undefined) {
        if (!isValidQueueName(deadLetterQueue)) throw corrupt("queueConsumers");
        entry(/** @type {string} */ (deadLetterQueue));
      }
    }
  }
  return queues;
}

/** @param {unknown} value */
function isCount(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
}

/** @param {unknown} value */
function text(value) {
  if (!(value instanceof Uint8Array) && typeof value !== "string") {
    throw new Error("queue stats reply carried a non-string field");
  }
  return typeof value === "string" ? value : utf8.decode(value);
}

/**
 * @param {unknown} reply
 * @param {number} expected
 */
function decodeQueueStats(reply, expected) {
  if (!Array.isArray(reply) || reply.length !== expected) {
    throw new Error("queue stats reply does not match the requested queues");
  }
  return reply.map((row) => {
    if (!Array.isArray(row) || row.length !== 5 || !Array.isArray(row[1])) {
      throw new Error("queue stats reply row is malformed");
    }
    const [messages, rawGroups, delayed, deadLetter, orphaned] = row;
    if (![messages, delayed, deadLetter, orphaned].every(isCount)) {
      throw new Error("queue stats reply carried a non-count length");
    }
    const groups = rawGroups.map((group) => {
      if (!Array.isArray(group) || group.length !== 5) {
        throw new Error("queue stats reply group is malformed");
      }
      const [name, consumers, pending, lag, lastDeliveredId] = group;
      if (!isCount(consumers) || !isCount(pending) || !(lag === -1 || isCount(lag))) {
        throw new Error("queue stats reply group carried a non-count field");
      }
      return {
        name: text(name),
        consumers,
        pending,
        lag: lag === -1 ? null : lag,
        lastDeliveredId: text(lastDeliveredId),
      };
    });
    return { messages, groups, delayed, deadLetter, orphaned };
  });
}
