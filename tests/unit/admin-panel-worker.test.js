import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";

import { handlePanelRequest } from "../../system-workers/admin-panel/src/panel.js";
import { makeRecordingFetch, withMockedFetch } from "../helpers/mock-fetch.js";
import { readRepositoryFile } from "../helpers/load-shared-module.js";
import { readJsonResponse } from "../helpers/response-json.js";

const PAGE = readRepositoryFile("system-workers/admin-panel/ui/index.html");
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
  assert.equal(html.match(new RegExp(`nonce="${RegExp.escape(nonce)}"`, "g"))?.length, 2);
});

test("admin panel inline script is the only script and parses", () => {
  const scripts = [...PAGE.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /nonce="__CSP_NONCE__"/);
  assert.doesNotThrow(() => new vm.Script(scripts[0][2], { filename: "admin-panel.js" }));
  assert.equal(/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(scripts[0][2]), false);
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
