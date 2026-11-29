// Namespace-wide read of every active worker's bundle metadata for
// operator views that aggregate bindings across workers.

import { ControlAbort } from "control-shared";
import { parseBundleMeta } from "control-lib";
import { bundleKey, routesKey } from "shared-worker-contract";

const MAX_ACTIVE_WORKERS = 1000;
const META_READ_BATCH_SIZE = 64;

/**
 * @typedef {import("shared-redis").RedisClient} RedisClient
 * @typedef {{ worker: string, version: string, meta: Record<string, unknown> }} ActiveBundle
 */

/**
 * @param {RedisClient} redis
 * @param {string} ns
 * @returns {Promise<ActiveBundle[]>} Sorted by worker name.
 * @throws {ControlAbort} 503 past the worker cap or when a route moves mid-read; 500 on corrupt metadata.
 */
export async function readActiveBundles(redis, ns) {
  const routes = /** @type {Array<[string, string]>} */ (Object.entries(await redis.hGetAll(routesKey(ns))))
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (routes.length > MAX_ACTIVE_WORKERS) {
    throw new ControlAbort(503, "active_worker_limit_exceeded", {
      message: `Namespace has more than ${MAX_ACTIVE_WORKERS} active workers`,
      namespace: ns,
    });
  }

  /** @type {ActiveBundle[]} */
  const bundles = [];
  for (let offset = 0; offset < routes.length; offset += META_READ_BATCH_SIZE) {
    const batch = routes.slice(offset, offset + META_READ_BATCH_SIZE);
    const metas = await redis.hGetMany(
      batch.map(([worker, version]) => [bundleKey(ns, worker, version), "__meta__"])
    );
    for (const [index, [worker, version]] of batch.entries()) {
      const raw = metas[index] ?? null;
      // Promote and version delete can move a route between the two reads;
      // only a route that still names the missing bundle is corruption.
      if (raw == null && await redis.hGet(routesKey(ns), worker) !== version) {
        throw new ControlAbort(503, "active_bundles_changed", {
          message: "Active workers changed during the read; retry",
          namespace: ns,
        });
      }
      const meta = parseBundleMeta(raw, {
        ns,
        worker,
        version,
        makeError: ({ message, reason }) => new ControlAbort(500, "corrupt_meta", {
          message,
          namespace: ns,
          name: worker,
          version,
          stage: "bundle_meta_parse",
          detail: reason,
        }),
      });
      bundles.push({ worker, version, meta });
    }
  }
  return bundles;
}

/**
 * @param {ActiveBundle} bundle
 * @param {string} field
 * @param {"object" | "array"} shape
 * @returns {unknown}
 * @throws {ControlAbort} 500 corrupt_meta when the field has another shape.
 */
export function activeBundleField({ worker, version, meta }, field, shape) {
  const value = meta[field];
  if (value === undefined) return shape === "array" ? [] : {};
  const ok = shape === "array"
    ? Array.isArray(value)
    : Boolean(value) && typeof value === "object" && !Array.isArray(value);
  if (!ok) {
    throw new ControlAbort(500, "corrupt_meta", {
      message: `Corrupt __meta__ field ${field} for ${worker}/${version}`,
      name: worker,
      version,
      stage: `${field}_shape`,
    });
  }
  return value;
}
