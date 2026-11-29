import { jsonError, jsonResponse, requireControlLog, requireControlRedis } from "control-shared";
import { d1DatabasesKey, isAdminAcceptableNs, workersIndexKey } from "control-lib";
import { aiProvidersKey } from "shared-ai-contract";
import { nsSecretsKey } from "shared-secret-keys";
import { hostsKey, routesKey } from "shared-worker-contract";

// Namespaces have no registry: a namespace exists while any of these
// namespace-owned DB 0 families has a key. Each family keeps its key builder
// as the single owner of the spelling; the scan prefix is derived from it.
const SET_FAMILIES = [
  { field: "workers", keyFor: workersIndexKey },
  { field: "hosts", keyFor: hostsKey },
  { field: "d1Databases", keyFor: d1DatabasesKey },
];
const HASH_FAMILIES = [
  { field: "activeWorkers", keyFor: routesKey },
  { field: "namespaceSecrets", keyFor: nsSecretsKey },
  { field: "aiProviders", keyFor: aiProvidersKey },
];

const MAX_SCANNED_KEYS = 10_000;
const SCAN_COUNT = 1000;
const COUNT_BATCH_SIZE = 64;

class NamespaceScanLimitError extends Error {}

/**
 * @param {{ scan(cursor: string, pattern: string, count?: number): Promise<[string, string[]]> }} session
 * @param {string} prefix
 * @param {number} budget
 */
async function scanPrefix(session, prefix, budget) {
  const keys = new Set();
  let cursor = "0";
  do {
    const [next, found] = await session.scan(cursor, `${prefix}*`, SCAN_COUNT);
    for (const key of found) {
      keys.add(key);
      if (keys.size > budget) throw new NamespaceScanLimitError();
    }
    cursor = next;
  } while (cursor !== "0");
  return keys;
}

// `secrets:<ns>:<worker>` shares the namespace-secret prefix; worker-level
// secrets already belong to a `workers:<ns>` member, so only the ns segment
// matters here.
/** @param {string} key @param {string} prefix */
function namespaceFromKey(key, prefix) {
  const ns = key.slice(prefix.length).split(":", 1)[0];
  return isAdminAcceptableNs(ns) ? ns : null;
}

/** @param {{ method: string, requestId: string }} args */
export async function handle({ method, requestId }) {
  if (method !== "GET") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }
  const redis = requireControlRedis();
  const log = requireControlLog();

  let namespaces;
  try {
    namespaces = await redis.session(async (session) => {
      const names = new Set();
      let scanned = 0;
      // SCAN calls share this held session, so keep them sequential.
      for (const { keyFor } of [...SET_FAMILIES, ...HASH_FAMILIES]) {
        const prefix = keyFor("");
        const keys = await scanPrefix(session, prefix, MAX_SCANNED_KEYS - scanned);
        scanned += keys.size;
        for (const key of keys) {
          const ns = namespaceFromKey(key, prefix);
          if (ns) names.add(ns);
        }
      }

      const sorted = [...names].toSorted();
      const rows = [];
      for (let offset = 0; offset < sorted.length; offset += COUNT_BATCH_SIZE) {
        const batch = sorted.slice(offset, offset + COUNT_BATCH_SIZE);
        const { setCards, hashLens } = await session.sCardManyAndHLenMany(
          SET_FAMILIES.flatMap(({ keyFor }) => batch.map(keyFor)),
          HASH_FAMILIES.flatMap(({ keyFor }) => batch.map(keyFor))
        );
        for (const [index, name] of batch.entries()) {
          /** @type {Record<string, string | number>} */
          const row = { name };
          for (const [family, { field }] of SET_FAMILIES.entries()) {
            row[field] = setCards[family * batch.length + index];
          }
          for (const [family, { field }] of HASH_FAMILIES.entries()) {
            row[field] = hashLens[family * batch.length + index];
          }
          rows.push(row);
        }
      }
      return rows;
    });
  } catch (err) {
    if (!(err instanceof NamespaceScanLimitError)) throw err;
    log("warn", "namespaces_scan_limit_exceeded", {
      request_id: requestId,
      max_keys: MAX_SCANNED_KEYS,
    });
    return jsonError(
      503,
      "namespace_scan_limit_exceeded",
      `Namespace discovery exceeds ${MAX_SCANNED_KEYS} namespace-owned keys`
    );
  }

  log("info", "namespaces_listed", { request_id: requestId, count: namespaces.length });
  return jsonResponse(200, { namespaces });
}
