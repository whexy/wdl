import {
  ControlAbort,
  controlAbortResponse,
  jsonError,
  jsonResponse,
  requireControlLog,
  requireControlRedis,
} from "control-shared";
import {
  doObjectRegistryKey,
  isValidScanCursor,
  parseBundleMeta,
  parseDoObjectRegistryMember,
  parseListLimit,
} from "control-lib";
import { bundleKey, doStorageIdKey, routesKey } from "shared-worker-contract";

const DEFAULT_OBJECT_PAGE = 100;
const MAX_OBJECT_PAGE = 1000;

/**
 * @param {{ method: string, url: URL, ns: string, name: string, requestId: string }} args
 */
export async function handle({ method, url, ns, name, requestId }) {
  if (method !== "GET") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }
  const limit = parseListLimit(url.searchParams.get("limit"), {
    defaultLimit: DEFAULT_OBJECT_PAGE,
    maxLimit: MAX_OBJECT_PAGE,
  });
  if (limit === null) {
    return jsonError(400, "invalid_limit", "limit must be a positive integer");
  }
  const cursor = url.searchParams.get("cursor") ?? "0";
  if (!isValidScanCursor(cursor)) {
    return jsonError(400, "invalid_cursor", "cursor must be a cursor returned by this endpoint");
  }

  const redis = requireControlRedis();
  const { field: activeVersion, value: storageId } = await redis.hGetAndGet(
    routesKey(ns),
    name,
    doStorageIdKey(ns, name)
  );

  /** @type {Array<{ binding: string, className: string }>} */
  let classes = [];
  try {
    if (activeVersion) {
      const rawMeta = await redis.hGet(bundleKey(ns, name, activeVersion), "__meta__");
      // Promote and delete can move the route between the two reads; only a
      // route that still names the missing bundle is corruption.
      if (rawMeta == null && await redis.hGet(routesKey(ns), name) !== activeVersion) {
        throw new ControlAbort(503, "active_bundles_changed", {
          message: "Active worker changed during the read; retry",
          namespace: ns,
          name,
        });
      }
      classes = doClassesFromMeta(ns, name, activeVersion, rawMeta);
    }
  } catch (err) {
    if (err instanceof ControlAbort) return controlAbortResponse(err);
    throw err;
  }

  // The registry is do-runtime's best-effort record of dispatched objects, so
  // its count and pages can lag or omit objects that exist in storage.
  const page = storageId
    ? await redis.sCardAndSScan(doObjectRegistryKey(storageId), cursor, limit)
    : { count: 0, cursor: "0", members: [] };
  const objects = [];
  let malformedObjects = 0;
  for (const member of page.members) {
    const parsed = parseDoObjectRegistryMember(member);
    if (parsed) objects.push(parsed);
    else malformedObjects += 1;
  }
  objects.sort((a, b) =>
    a.className.localeCompare(b.className) || a.objectName.localeCompare(b.objectName)
  );

  requireControlLog()("info", "durable_objects_listed", {
    request_id: requestId,
    namespace: ns,
    worker: name,
    count: objects.length,
  });
  return jsonResponse(200, {
    namespace: ns,
    name,
    activeVersion,
    storageId,
    classes,
    objectCount: page.count,
    objects,
    malformedObjects,
    cursor: page.cursor === "0" ? null : page.cursor,
  });
}

/**
 * @param {string} ns @param {string} name @param {string} version @param {unknown} rawMeta
 * @returns {Array<{ binding: string, className: string }>}
 */
function doClassesFromMeta(ns, name, version, rawMeta) {
  /** @param {string} stage @param {string} [detail] */
  const corrupt = (stage, detail) => new ControlAbort(500, "corrupt_meta", {
    message: `Corrupt __meta__ for ${ns}/${name}/${version}`,
    namespace: ns, name, version, stage,
    ...(detail ? { detail } : {}),
  });
  const meta = parseBundleMeta(rawMeta, {
    ns,
    worker: name,
    version,
    makeError: ({ reason }) => corrupt("bundle_meta_parse", reason),
  });
  const bindings = meta.bindings ?? {};
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw corrupt("bindings_shape");
  }
  const classes = [];
  for (const [binding, spec] of Object.entries(bindings)) {
    if (!spec || typeof spec !== "object" || spec.type !== "do") continue;
    if (typeof spec.className !== "string") throw corrupt("bindings_shape");
    classes.push({ binding, className: spec.className });
  }
  return classes.toSorted((a, b) => a.binding.localeCompare(b.binding));
}
