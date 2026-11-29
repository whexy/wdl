import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";

import { assemblePage, handlePanelRequest } from "../../system-workers/admin-panel/src/panel.js";
import { makeRecordingFetch, withMockedFetch } from "../helpers/mock-fetch.js";
import { readRepositoryFile } from "../helpers/load-shared-module.js";
import { readJsonResponse } from "../helpers/response-json.js";

const UI = "system-workers/admin-panel/ui";
const SCRIPT_FILES = ["core.html", "workers.html", "data.html", "platform.html", "resources.html"];
const PAGE = assemblePage(
  readRepositoryFile(`${UI}/index.html`),
  SCRIPT_FILES.map((file) => readRepositoryFile(`${UI}/${file}`))
);
const SCRIPTS = [...PAGE.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
const ENV = { CONTROL_URL: "https://ctl.example.com/_control/" };

/** @param {string} path @param {RequestInit} [init] */
function panelRequest(path, init) {
  return new Request(`https://panel.example.com${path}`, init);
}

/** @param {Response} response */
function nonceFromCsp(response) {
  const csp = response.headers.get("content-security-policy") || "";
  const match = /script-src 'nonce-([^']+)'/.exec(csp);
  assert.ok(match, `script nonce missing from CSP: ${csp}`);
  return match[1];
}

test("admin panel page carries a fresh nonce shared by its CSP and inline tags", async () => {
  const first = await handlePanelRequest(panelRequest("/"), ENV, PAGE);
  const second = await handlePanelRequest(panelRequest("/"), ENV, PAGE);

  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "text/html; charset=utf-8");
  const csp = first.headers.get("content-security-policy") || "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  const nonce = nonceFromCsp(first);
  assert.match(csp, new RegExp(`style-src 'nonce-${RegExp.escape(nonce)}'`));
  assert.notEqual(nonceFromCsp(second), nonce);

  const html = await first.text();
  assert.equal(html.includes("__CSP_NONCE__"), false);
  // One style block plus every script chunk.
  assert.equal(html.match(new RegExp(`nonce="${RegExp.escape(nonce)}"`, "g"))?.length, 1 + SCRIPT_FILES.length);
});

test("admin panel joins one nonce-tagged inline script per chunk, and each parses", () => {
  assert.equal(SCRIPTS.length, SCRIPT_FILES.length);
  SCRIPTS.forEach(([, attrs, source], index) => {
    const filename = `admin-panel/${SCRIPT_FILES[index]}`;
    assert.match(attrs, /^\s*nonce="__CSP_NONCE__"\s*$/, filename);
    assert.doesNotThrow(() => new vm.Script(source, { filename }));
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(source), false, filename);
  });
  assert.equal(PAGE.includes("<!--panel:scripts-->"), false);
});

test("admin panel test page uses the script chunks the worker imports, in order", () => {
  const imported = [...readRepositoryFile("system-workers/admin-panel/src/index.js")
    .matchAll(/from "\.\.\/ui\/([\w-]+\.html)"/g)].map((match) => match[1]);
  assert.deepEqual(imported, ["index.html", ...SCRIPT_FILES]);
});

test("admin panel page assembly requires exactly one scripts placeholder", () => {
  assert.throws(() => assemblePage("<body></body>", []), /exactly once/);
  assert.throws(() => assemblePage("<!--panel:scripts--><!--panel:scripts-->", []), /exactly once/);
  assert.equal(assemblePage("a<!--panel:scripts-->b", ["$&", "$'"]), "a$&\n$'b");
});

test("admin panel relays the Control API with only the headers Control reads", async () => {
  /** @type {Array<{ url: string, init: RequestInit }>} */
  const calls = [];
  const upstream = new Response('{"ok":true}', {
    status: 201,
    headers: {
      "content-type": "application/json",
      "x-request-id": "rid-1",
      "set-cookie": "upstream=1",
    },
  });
  const response = await withMockedFetch(makeRecordingFetch(calls, { response: upstream }), () =>
    handlePanelRequest(panelRequest("/api/ns/demo/r2/buckets/b/objects/a%2Fb?prefix=x", {
      method: "PUT",
      headers: {
        "x-admin-token": "tok",
        "content-type": "application/json",
        cookie: "session=1",
        "x-forwarded-for": "203.0.113.1",
        "sec-fetch-site": "same-origin",
      },
      body: "{}",
    }), ENV, PAGE));

  assert.equal(response.status, 201);
  assert.equal(await response.text(), '{"ok":true}');
  assert.equal(response.headers.get("x-request-id"), "rid-1");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ctl.example.com/_control/ns/demo/r2/buckets/b/objects/a%2Fb?prefix=x");
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.redirect, "manual");
  const headers = /** @type {Headers} */ (calls[0].init.headers);
  assert.deepEqual([...headers.keys()].toSorted(), ["content-type", "x-admin-token"]);
});

test("admin panel relay returns R2 object metadata headers only for HEAD", async () => {
  const metadata = {
    "content-type": "image/png",
    "content-length": "42",
    etag: '"abc"',
    "last-modified": "Sun, 01 Nov 2026 00:00:00 GMT",
    "cache-control": "max-age=60",
    "content-disposition": "inline",
    "content-encoding": "gzip",
    "content-language": "en",
    expires: "Mon, 02 Nov 2026 00:00:00 GMT",
    "x-amz-meta-owner": "web",
    "set-cookie": "upstream=1",
    "x-amz-request-id": "s3-internal",
  };
  const path = "/api/ns/demo/r2/buckets/b/objects/a%2Fb.png";
  /** @param {string} method */
  const relayed = (method) => withMockedFetch(
    makeRecordingFetch([], { response: () => new Response(null, { status: 200, headers: metadata }) }),
    () => handlePanelRequest(panelRequest(path, { method, headers: { "x-admin-token": "t" } }), ENV, PAGE));

  const head = await relayed("HEAD");
  const renamed = { "cache-control": "x-wdl-object-cache-control", expires: "x-wdl-object-expires" };
  for (const [name, value] of Object.entries(metadata)) {
    if (name in renamed) continue;
    const expected = name === "set-cookie" || name === "x-amz-request-id" ? null : value;
    assert.equal(head.headers.get(name), expected, name);
  }
  assert.equal(head.headers.get("x-wdl-object-cache-control"), "max-age=60");
  assert.equal(head.headers.get("x-wdl-object-expires"), "Mon, 02 Nov 2026 00:00:00 GMT");
  assert.equal(head.headers.get("cache-control"), "no-store");
  assert.equal(head.headers.get("expires"), null);

  const get = await relayed("GET");
  assert.equal(get.headers.get("content-type"), "image/png");
  for (const name of ["content-length", "etag", "content-encoding", "x-amz-meta-owner"]) {
    assert.equal(get.headers.get(name), null, name);
  }
});

test("admin panel relay returns KV value metadata with the value bytes", async () => {
  const response = await withMockedFetch(
    makeRecordingFetch([], {
      response: () => new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-wdl-kv-metadata": '{"owner":"caf\\u00e9"}',
          "x-wdl-internal": "1",
        },
      }),
    }),
    () => handlePanelRequest(panelRequest("/api/ns/demo/kv/cache/value?key=a%2Fb", { headers: { "x-admin-token": "t" } }), ENV, PAGE));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-wdl-kv-metadata"), '{"owner":"caf\\u00e9"}');
  assert.equal(response.headers.get("x-wdl-internal"), null);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
});

test("admin panel relay keeps every path under the configured Control URL", async () => {
  /** @type {Array<{ url: string, init: RequestInit }>} */
  const calls = [];
  const paths = ["/api/..%2F..%2F//evil.example/x", "/api//evil.example/x"];
  await withMockedFetch(makeRecordingFetch(calls), async () => {
    for (const path of paths) {
      await handlePanelRequest(panelRequest(path, { headers: { "x-admin-token": "t" } }), ENV, PAGE);
    }
    // Dot segments resolve before routing, so this never reaches the relay.
    const escaped = panelRequest("/api/whoami/%2e%2e/%2e%2e/tenant/worker", { headers: { "x-admin-token": "t" } });
    await readJsonResponse(await handlePanelRequest(escaped, ENV, PAGE), 404);
  });
  assert.equal(calls.length, paths.length);
  for (const call of calls) assert.match(call.url, /^https:\/\/ctl\.example\.com\/_control\//);
});

test("admin panel relay accepts a Control URL without a path prefix", async () => {
  /** @type {Array<{ url: string, init: RequestInit }>} */
  const calls = [];
  await withMockedFetch(makeRecordingFetch(calls), () =>
    handlePanelRequest(panelRequest("/api/whoami", { headers: { "x-admin-token": "t" } }),
      { CONTROL_URL: "https://ctl.example.com" }, PAGE));
  assert.equal(calls[0].url, "https://ctl.example.com/whoami");
});

test("admin panel relay rejects requests before contacting Control", async () => {
  const cases = [
    {
      request: panelRequest("/api/namespaces", { headers: { "sec-fetch-site": "cross-site", "x-admin-token": "t" } }),
      env: ENV, status: 403, error: "cross_site_request",
    },
    { request: panelRequest("/api/namespaces"), env: ENV, status: 401, error: "missing_admin_token" },
    {
      request: panelRequest("/api/namespaces", { headers: { "x-admin-token": "t" } }),
      env: { CONTROL_URL: "ftp://ctl.example.com" }, status: 503, error: "control_url_not_configured",
    },
    {
      request: panelRequest("/api/namespaces", { headers: { "x-admin-token": "t" } }),
      env: {}, status: 503, error: "control_url_not_configured",
    },
  ];
  /** @type {unknown[]} */
  const calls = [];
  await withMockedFetch(makeRecordingFetch(calls), async () => {
    for (const { request, env, status, error } of cases) {
      const body = await readJsonResponse(await handlePanelRequest(request, env, PAGE), status, error);
      assert.equal(body.error, error);
      assert.equal(typeof body.message, "string");
    }
  });
  assert.equal(calls.length, 0);
});

test("admin panel relay reports an unreachable Control as 502", async () => {
  const response = await withMockedFetch(async () => { throw new TypeError("connect failed"); }, () =>
    handlePanelRequest(panelRequest("/api/whoami", { headers: { "x-admin-token": "t" } }), ENV, PAGE));
  const body = await readJsonResponse(response, 502);
  assert.equal(body.error, "control_unreachable");
});

test("admin panel answers unknown paths and methods with JSON errors", async () => {
  assert.equal((await readJsonResponse(await handlePanelRequest(panelRequest("/app.js"), ENV, PAGE), 404)).error, "not_found");
  assert.equal(
    (await readJsonResponse(await handlePanelRequest(panelRequest("/", { method: "POST" }), ENV, PAGE), 405)).error,
    "method_not_allowed"
  );
});
