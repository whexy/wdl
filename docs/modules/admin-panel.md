# Admin Panel

## Purpose

The admin panel is a browser UI for operators. It covers the Control API: namespaces,
tokens, and route reload globally; per namespace, workers and their versions and
secrets, D1 databases with a SQL console, R2 objects, Workflows, AI providers,
namespace secrets, declared hosts, and live log tails. It is a client of the Control
API with no privileges of its own: every action is authorized by Control against the
token the operator signs in with.

## Current Implementation

The panel is the optional `__system__` worker `system-workers/admin-panel/`:

- `src/panel.js` serves the page on `GET /` and relays `/api/<path>` to
  `<CONTROL_URL>/<path>`.
- `ui/index.html` is the page shell and its one inline style block. `ui/core.html`,
  `ui/workers.html`, `ui/data.html`, and `ui/platform.html` each hold one inline script.
  `src/index.js` imports all five as Text modules and `assemblePage()` joins the scripts
  into the shell at its `<!--panel:scripts-->` marker. The CLI types uploaded modules
  by file extension and uploads every `.js` file as an ES module, so browser code lives
  in `.html` files.
- `core.html` owns the DOM builder, the Control client, the dialog, the sidebar, and
  the hash router. View scripts register a renderer per route in `VIEWS`; the sidebar
  lists namespace sections in `NS_SECTIONS` order, and the worker and database pages
  render their blocks from `WORKER_SECTIONS` and `DATABASE_SECTIONS`. A new section is
  one list entry plus one renderer.

The page follows the Frost design language, translated to plain CSS: the Frost token
values the page uses are `:root` custom properties named after Frost's semantic tokens,
and the component classes it uses are copied from Frost's `components.css`. It is light
only, uses no status colors, and shows errors as ink text. The layout is a full-width
dashboard with a left sidebar, which becomes a drawer below 1024px; page surfaces go
edge to edge below 640px, and wide tables scroll inside their own container.

The page signs in through `GET /whoami` and keeps the token in `sessionStorage`, so it
is scoped to the tab and cleared when the tab closes. The `whoami` principal decides the
global sidebar items: `ops` sees Namespaces, Tokens, and Reload; `ops-observer` sees
Namespaces; a namespace-bound token goes straight to its own namespace. Views:

| View | Control calls |
|---|---|
| Namespaces | `GET /namespaces` |
| Tokens | `GET` / `POST /auth/tokens`, `DELETE /auth/tokens/<id>` |
| Reload | `POST /reload` |
| Workers | `GET /ns/<ns>/workers` |
| Worker | `GET .../worker/<name>/versions`, `POST .../promote`, `DELETE .../versions/<v>`, `GET .../secrets`, `PUT` / `DELETE .../secrets/<KEY>`, `POST .../delete?dry_run=1` then `POST .../delete` |
| D1 | `GET` / `POST /ns/<ns>/d1/databases`, `DELETE .../<db>`, `POST .../<db>/query`, `GET .../<db>/migrations`, `POST .../<db>/migrations/status` |
| R2 | `GET /ns/<ns>/r2/buckets`, `GET .../<bucket>/objects?prefix=&delimiter=/&cursor=`, `HEAD` / `GET` / `DELETE .../objects/<key>` |
| Workflows | `GET /ns/<ns>/workflows`, `GET .../<worker>/<workflow>/instances`, `GET .../instances/<id>?includeSteps=true`, `POST .../instances/<id>/{pause,resume,restart,terminate}` |
| AI | `GET /ns/<ns>/ai/providers`, `PUT` / `DELETE .../providers/<name>`, `PUT .../providers/<name>/credential`, `GET /ns/<ns>/ai/models` |
| Secrets | `GET /ns/<ns>/secrets`, `PUT` / `DELETE /ns/<ns>/secrets/<KEY>` |
| Hosts | `GET` / `POST /ns/<ns>/hosts` |
| Logs | `GET /ns/<ns>/logs/tail?worker=...` as a streamed SSE `fetch` |

Whole-worker delete always shows the dry-run impact first and requires typing the
worker name. It refuses to proceed while the dry run reports blockers. Deleting a D1
database also requires typing its name. An issued token's plaintext is shown once, in a
dialog with a copy action.

The D1 console sends the SQL, the mode (`all`, `raw`, `run`, or `exec`), and optional
JSON params, and renders object or column/row results as a table. Migration status
reads `.sql` files the operator picks, named and checksummed (SHA-256 of the file text)
the way the CLI names and checksums its migrations directory, so status compares the
same identities. R2 browsing lists one `/`-delimited level at a time and pages with
the Control cursor; a download fetches the object with the token header and saves it
through a short-lived object URL.

## Interfaces

- `GET /`: the page, with a fresh CSP nonce for each response.
- `/api/<path>`: relayed to Control with the same method, query, and body. Only
  `x-admin-token`, `content-type`, `accept`, and `last-event-id` are forwarded; only
  `content-type` and `x-request-id` come back, and on `HEAD` also the R2 object
  metadata headers `content-length`, `etag`, `last-modified`, `content-disposition`,
  `content-encoding`, `content-language`, and `x-amz-meta-*`. A `HEAD` response has
  no body, so these cannot disagree with bytes the relay streams. The object's
  `cache-control` and `expires` come back as `x-wdl-object-cache-control` and
  `x-wdl-object-expires`, so the relay's own `no-store` stays in force. Upstream
  redirects are not followed.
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
  and properties, never HTML strings, so namespace, worker, log, SQL result, and
  object metadata content cannot inject markup. Downloads use a `blob:` object URL
  created from the fetched bytes, never a URL that carries the token.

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

`ops-observer` tokens can sign in and browse; Control rejects their writes with 403,
and the page shows that error.

## Observability

The worker logs `admin_panel_control_unreachable` (warn) when the relay cannot reach
Control. Control's own request logs record every relayed call.

## Tests That Protect This Module

- `tests/unit/admin-panel-worker.test.js`: CSP nonce on the style and every script
  chunk, page assembly from the modules `src/index.js` imports, a parse check and an
  HTML-string ban for each script, relay header allowlists including the `HEAD`-only
  object metadata, origin pinning, and pre-forward rejections.
- `tests/unit/control-handlers-namespaces.test.js` and the `/namespaces` route and
  auth rows in `control-lib`, `control-index`, and `auth-lib` tests.

## Known Constraints And Non-Goals

- No deploy from the browser; bundling stays with the CLI.
- No namespace deletion: Control has no such operation.
- D1 migrations can be listed and checked, not applied; apply stays with the CLI.
- No R2 upload or bucket creation, no Workflow instance creation, and no delegated
  token issue from the panel.
- The namespace switcher suggests the namespaces `GET /namespaces` returns; a
  namespace whose only state is KV, R2 objects, or tokens is not listed there but can
  be typed in.
- Multi-worker log tails cannot resume after a disconnect, the same as in the CLI.
