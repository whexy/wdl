# Admin Panel

## Purpose

The admin panel is a browser UI for operators. It covers the Control API: namespaces,
tokens, and route reload globally; per namespace, a resource overview, workers with
their versions, version configuration, secrets, and Durable Objects, D1 databases with
a SQL console, R2 objects, KV data, queue backlogs, cron triggers, Workflows, AI
providers, namespace secrets, declared hosts, and live log tails. It is a client of the
Control API with no privileges of its own: every action is authorized by Control
against the token the operator signs in with.

## Current Implementation

The panel is the optional `__system__` worker `system-workers/admin-panel/`:

- `src/panel.js` serves the page on `GET /` and relays `/api/<path>` to
  `<CONTROL_URL>/<path>`.
- `ui/index.html` is the page shell and its one inline style block. `ui/core.html`,
  `ui/workers.html`, `ui/data.html`, `ui/platform.html`, and `ui/resources.html` each
  hold one inline script. `src/index.js` imports all six as Text modules and
  `assemblePage()` joins the scripts into the shell at its `<!--panel:scripts-->`
  marker. The CLI types uploaded modules by file extension and uploads every `.js` file
  as an ES module, so browser code lives in `.html` files.
- `core.html` owns the DOM builder, the Control client, the dialog, the sidebar, and
  the hash router. View scripts register a renderer per route in `VIEWS`; the sidebar
  lists namespace sections in `NS_SECTIONS` order and groups, and the worker and
  database pages render their blocks from `WORKER_SECTIONS` and `DATABASE_SECTIONS`. A
  new section is one list entry plus one renderer. `#/ns/<ns>` opens the namespace
  Overview, and `#/ns/<ns>/workers/<name>/<section>` scrolls the worker page to that
  section.

The page follows the Frost design language in dashboard mode, translated to plain CSS:
the inline style copies Frost's tokens for both themes, its component classes, and its
terminal palette value for value, then adds the panel layout. It follows
`prefers-color-scheme` unless `<html>` carries `data-theme="light"` or
`data-theme="dark"`; the page itself sets no theme. Font families are named but not
loaded, so under the CSP they fall back to system fonts. Status colors mark state:
active versions, set credentials, and applied migrations are ok; partial data, pending
migrations, and missing credentials are warn; failures and destructive actions are
danger. A failed view load is a page-wide notice, a failed section read or row action is
error text under its block, a change that worked but shows no visible effect is
confirmed by a toast, and an unavailable value is a faint `–`. The D1 SQL editor, the
log tail, KV values, and JSON output sit on Frost's terminal surface, dark in both
themes. While the current view has reads in flight the page is busy: content dims and
the refresh icon spins. Refresh, and the reload after a change, keep the current view on
screen until the new render has its data; a newer render always replaces an older one.
The layout is a full-width dashboard with a left sidebar, which becomes a drawer below
1024px; page surfaces go edge to edge below 640px, and wide tables scroll inside their
own container.

The page signs in through `GET /whoami` and keeps the token in `sessionStorage`, so it
is scoped to the tab and cleared when the tab closes. The `whoami` principal decides the
global sidebar items: `ops` sees Namespaces, Tokens, and Reload; `ops-observer` sees
Namespaces; a namespace-bound token goes straight to its own namespace. Views:

| View | Control calls |
|---|---|
| Namespaces | `GET /namespaces` |
| Tokens | `GET` / `POST /auth/tokens`, `DELETE /auth/tokens/<id>` |
| Reload | `POST /reload` |
| Overview | `GET /ns/<ns>/workers`, `.../d1/databases`, `.../r2/buckets` and `.../workflows` (every page, up to 20), `.../kv`, `.../queues`, `.../ai/providers`, `.../secrets`, `.../hosts`, and `GET .../worker/<name>/versions/<v>` for each active version |
| Workers | `GET /ns/<ns>/workers` |
| Worker | `GET .../worker/<name>/versions`, `GET .../versions/<v>`, `POST .../promote`, `DELETE .../versions/<v>`, `GET .../secrets`, `PUT` / `DELETE .../secrets/<KEY>`, `GET .../durable-objects?cursor=`, `POST .../delete?dry_run=1` then `POST .../delete` |
| D1 | `GET` / `POST /ns/<ns>/d1/databases`, `DELETE .../<db>`, `POST .../<db>/query`, `GET .../<db>/migrations`, `POST .../<db>/migrations/status` |
| R2 | `GET /ns/<ns>/r2/buckets`, `GET .../<bucket>/objects?prefix=&delimiter=/&cursor=`, `HEAD` / `GET` / `DELETE .../objects/<key>` |
| KV | `GET /ns/<ns>/kv`, `GET .../kv/<id>/keys?prefix=&cursor=`, `GET .../kv/<id>/value?key=` |
| Durable Objects | `GET /ns/<ns>/workers`, then `GET .../worker/<name>/durable-objects?limit=1` for each active worker |
| Queues | `GET /ns/<ns>/queues` |
| Cron | `GET /ns/<ns>/workers`, then `GET .../worker/<name>/versions/<v>` for each active version |
| Workflows | `GET /ns/<ns>/workflows`, `GET .../<worker>/<workflow>/instances`, `GET .../instances/<id>?includeSteps=true`, `POST .../instances/<id>/{pause,resume,restart,terminate}` |
| AI | `GET /ns/<ns>/ai/providers`, `PUT` / `DELETE .../providers/<name>`, `PUT .../providers/<name>/credential`, `GET /ns/<ns>/ai/models` |
| Secrets | `GET /ns/<ns>/secrets`, `PUT` / `DELETE /ns/<ns>/secrets/<KEY>` |
| Hosts | `GET` / `POST /ns/<ns>/hosts` |
| Logs | `GET /ns/<ns>/logs/tail?worker=...` as a streamed SSE `fetch` |

Whole-worker delete always shows the dry-run impact first and requires typing the
worker name. It refuses to proceed while the dry run reports blockers. Deleting a D1
database also requires typing its name. An issued token's plaintext is shown once, in a
dialog with a copy action. Promoting or deleting a version reloads the whole worker
page, since configuration and Durable Objects follow the active version.

The Overview is a set of Frost stat rows with one count per resource family, each label
linking to its section. Counts load in parallel; a family whose read fails shows a faint
`–` with the error in its tooltip, and a notice names every unavailable family. Durable
Object classes and cron triggers come from the active versions' configurations, read at
most six at a time (the Cron and Durable Objects views share that cap), so either count
is unavailable when any active configuration cannot be read. The worker page's Config
section shows the active version (or the newest retained version when none is active)
and offers every retained version. For a non-active version it compares against the
active one: differing fields and rows are bold, rows only the active version has are
struck through, and the section head counts the differences. Binding targets link to the
D1 database, R2 bucket, KV namespace, queue, Durable Object section, or service worker
they name. Its Durable Objects section appears only when the active version binds a
class, and pages the best-effort object registry with the Control cursor. Reads
assembled from active bundles (`/kv`, `/queues`) retry once on 503
`active_bundles_changed`.

The D1 console sends the SQL, the mode (`all`, `raw`, `run`, or `exec`), and optional
JSON params, and renders object or column/row results as a table. Migration status
reads `.sql` files the operator picks, named and checksummed (SHA-256 of the file text)
the way the CLI names and checksums its migrations directory, so status compares the
same identities. R2 browsing lists one `/`-delimited level at a time and pages with
the Control cursor; a download fetches the object with the token header and saves it
through a short-lived object URL. KV key lists are unordered and can return empty pages
with a cursor, so the first load follows the cursor until it has keys, and More stays
until the cursor is `null`; the prefix filter is remembered for the tab. A KV value is
shown as text when it decodes as UTF-8 (pretty-printed when it parses as JSON, first 256
KiB) and as a hex dump of its first 4 KiB otherwise, with its `x-wdl-kv-metadata`
metadata, and downloads through the same object-URL path as R2.

## Interfaces

- `GET /`: the page, with a fresh CSP nonce for each response.
- `/api/<path>`: relayed to Control with the same method, query, and body. Only
  `x-admin-token`, `content-type`, `accept`, and `last-event-id` are forwarded; only
  `content-type`, `x-request-id`, and the KV value metadata header `x-wdl-kv-metadata`
  come back, and on `HEAD` also the R2 object metadata headers `content-length`,
  `etag`, `last-modified`, `content-disposition`, `content-encoding`,
  `content-language`, and `x-amz-meta-*`. A `HEAD` response has no body, so these
  cannot disagree with bytes the relay streams. The object's `cache-control` and
  `expires` come back as `x-wdl-object-cache-control` and `x-wdl-object-expires`, so
  the relay's own `no-store` stays in force. Upstream redirects are not followed.
- Relay errors are JSON `{ error, message }`: 401 `missing_admin_token`, 403
  `cross_site_request`, 503 `control_url_not_configured`, and 502
  `control_unreachable`. Anything else is Control's own response.

## Security Boundaries

- The relay is not an authorization layer. Control authorizes each request from the
  forwarded token exactly as it does for the CLI. Anyone who can reach the panel host
  can reach Control's admin API, but no more than through the admin host itself.
- The panel runs in `__system__` and handles ops tokens in transit, so its code must
  stay platform-owned. Never deploy it into a tenant namespace, where any holder of
  that namespace's token could replace it and collect operator tokens.
- Requests with `Sec-Fetch-Site` other than `same-origin` are rejected before
  forwarding. Together with the required custom token header, this keeps other sites
  from driving the relay.
- The page CSP allows only the nonce-tagged inline script and style and same-origin
  `connect-src`, and sets `frame-ancestors 'none'`. All responses send `nosniff`,
  `no-referrer`, and `no-store`. The script builds DOM through `textContent`
  and properties, never HTML strings, so namespace, worker, log, SQL result, object
  metadata, var, and KV key, value, and metadata content cannot inject markup.
  Downloads use a `blob:` object URL created from the fetched bytes, never a URL that
  carries the token.

## Deployment / Rollout Notes

Deploy it with an `ops` token, after `GET /namespaces` is live in Control:

1. Pick a host on an operator domain (not the platform domain) and declare it on
   `__system__`. The POST replaces the namespace's declared set, so include the hosts
   `GET /ns/__system__/hosts` already returns:

   ```bash
   curl -X POST "$CONTROL_URL/ns/__system__/hosts" \
     -H "x-admin-token: $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"hosts":["admin-panel.example.com"]}'
   ```

2. Put that host in `routes` in `system-workers/admin-panel/wrangler.toml`.
3. Set Control's public URL, then deploy:

   ```bash
   printf '%s' "$CONTROL_URL" \
     | wdl secret put --ns __system__ --worker admin-panel CONTROL_URL
   wdl deploy system-workers/admin-panel --ns __system__
   ```

`CONTROL_URL` is the same control URL the CLI uses: an `http(s)` URL that reaches
Control through the gateway's `ADMIN_HOST`, optionally with a path prefix when an edge
serves Control under one (for example `/_control`). `__system__` workers have private
and public outbound, so an in-cluster URL works. The page calls the relay with relative
URLs, so an edge may also serve the panel itself under a path prefix, as long as the
page URL ends in `/`.

`ops-observer` tokens can sign in and browse; Control rejects their writes, R2 object
bodies, and KV values with 403, and the page shows that error.

## Observability

The worker logs `admin_panel_control_unreachable` (warn) when the relay cannot reach
Control. Control's own request logs record every relayed call.

## Tests That Protect This Module

- `tests/unit/admin-panel-worker.test.js`: CSP nonce on the style and every script
  chunk, page assembly from the modules `src/index.js` imports, a parse check and an
  HTML-string ban for each script, relay header allowlists including the `HEAD`-only
  object metadata and the KV value metadata, origin pinning, and pre-forward
  rejections.
- `tests/unit/control-handlers-namespaces.test.js` and the `/namespaces` route and
  auth rows in `control-lib`, `control-index`, and `auth-lib` tests.

## Known Constraints And Non-Goals

- No deploy from the browser; bundling stays with the CLI.
- No namespace deletion: Control has no such operation.
- D1 migrations can be listed and checked, not applied; apply stays with the CLI.
- No R2 upload or bucket creation, no KV or queue writes, no Workflow instance
  creation, and no delegated token issue from the panel.
- KV namespaces and queues are the ones active workers declare, as Control lists them;
  a KV id whose only state is stored data opens by URL (`#/ns/<ns>/kv/<id>`). Durable
  Object counts come from the best-effort registry and can miss objects. KV expiration
  is not shown because Control does not return it.
- The namespace switcher suggests the namespaces `GET /namespaces` returns; a
  namespace whose only state is KV, R2 objects, or tokens is not listed there but can
  be typed in.
- Multi-worker log tails cannot resume after a disconnect, the same as in the CLI.
