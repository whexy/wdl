# Admin Panel

## Purpose

The admin panel is a browser UI for operators. It lists namespaces and manages each
one's workers, namespace secrets, declared hosts, and D1 databases, and live-tails
worker logs. It is a client of the Control API with no privileges of its own: every
action is authorized by Control against the token the operator signs in with.

## Current Implementation

The panel is the optional `__system__` worker `system-workers/admin-panel/`:

- `src/panel.js` serves the page on `GET /` and relays `/api/<path>` to
  `<CONTROL_URL>/<path>`.
- `ui/index.html` is the whole single-page app: markup, one inline style block, and one
  inline script. Wrangler bundles it as a Text module. The CLI types uploaded modules by
  file extension, so browser code cannot live in a separate `.js` file.

The page signs in through `GET /whoami` and keeps the token in `sessionStorage`, so it
is scoped to the tab and cleared when the tab closes. Views:

| View | Control calls |
|---|---|
| Namespaces | `GET /namespaces` |
| Workers | `GET /ns/<ns>/workers`, `POST .../promote`, `POST .../delete?dry_run=1` then `POST .../delete` |
| Secrets | `GET /ns/<ns>/secrets`, `PUT` / `DELETE /ns/<ns>/secrets/<KEY>` |
| Hosts | `GET` / `POST /ns/<ns>/hosts` |
| D1 | `GET /ns/<ns>/d1/databases` |
| Logs | `GET /ns/<ns>/logs/tail?worker=...` as a streamed SSE `fetch` |

Whole-worker delete always shows the dry-run impact first and requires typing the
worker name. It refuses to proceed while the dry run reports blockers.

## Interfaces

- `GET /`: the page, with a fresh CSP nonce for each response.
- `/api/<path>`: relayed to Control with the same method, query, and body. Only
  `x-admin-token`, `content-type`, `accept`, and `last-event-id` are forwarded; only
  `content-type` and `x-request-id` come back. Upstream redirects are not followed.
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
  and properties, never HTML strings, so namespace, worker, and log content
  cannot inject markup.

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

- `tests/unit/admin-panel-worker.test.js`: CSP nonce, relay header allowlists, origin
  pinning, pre-forward rejections, and a parse check of the inline script.
- `tests/unit/control-handlers-namespaces.test.js` and the `/namespaces` route and
  auth rows in `control-lib`, `control-index`, and `auth-lib` tests.

## Known Constraints And Non-Goals

- No deploy from the browser; bundling stays with the CLI.
- No namespace deletion: Control has no such operation.
- Worker-level secrets, D1 queries and migrations, R2 objects, AI providers,
  workflows, and tokens are not in the panel yet; use the CLI.
- Multi-worker log tails cannot resume after a disconnect, the same as in the CLI.
