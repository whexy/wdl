# Admin Panel

## Purpose

Admin panel 是面向运维者的浏览器 UI。它列出 namespace，并管理每个 namespace 的 worker、namespace secret、declared host 和 D1 database，还能 live-tail worker 日志。它只是 Control API 的 client，自身不持有任何权限：每个操作都由 Control 根据运维者登录时提供的 token 授权。

## Current Implementation

Panel 是可选的 `__system__` worker `system-workers/admin-panel/`：

- `src/panel.js` 在 `GET /` 上返回页面，并把 `/api/<path>` 转发到 `<CONTROL_URL>/<path>`。
- `ui/index.html` 就是整个单页应用：markup、一个 inline style block 和一个 inline script。Wrangler 把它打包成 Text module。CLI 按文件扩展名判断上传 module 的类型，所以浏览器代码不能放在单独的 `.js` 文件里。

页面通过 `GET /whoami` 登录，并把 token 保存在 `sessionStorage` 中，因此只在当前 tab 内有效，关闭 tab 即清除。各视图：

| 视图 | Control 调用 |
|---|---|
| Namespaces | `GET /namespaces` |
| Workers | `GET /ns/<ns>/workers`、`POST .../promote`、先 `POST .../delete?dry_run=1` 再 `POST .../delete` |
| Secrets | `GET /ns/<ns>/secrets`、`PUT` / `DELETE /ns/<ns>/secrets/<KEY>` |
| Hosts | `GET` / `POST /ns/<ns>/hosts` |
| D1 | `GET /ns/<ns>/d1/databases` |
| Logs | 以流式 SSE `fetch` 调用 `GET /ns/<ns>/logs/tail?worker=...` |

整 worker 删除总是先展示 dry-run 影响，并要求输入 worker 名称确认。只要 dry run 报告 blocker，就拒绝继续。

## Interfaces

- `GET /`：返回页面，每个响应使用新的 CSP nonce。
- `/api/<path>`：以相同 method、query 和 body 转发到 Control。只转发 `x-admin-token`、`content-type`、`accept` 和 `last-event-id`；响应只带回 `content-type` 和 `x-request-id`。不跟随上游 redirect。
- Relay 错误是 JSON `{ error, message }`：401 `missing_admin_token`、403 `cross_site_request`、503 `control_url_not_configured` 和 502 `control_unreachable`。其它响应都来自 Control 本身。

## Security Boundaries

- Relay 不是授权层。Control 对每个请求都按转发来的 token 授权，与 CLI 完全相同。能访问 panel host 的人就能访问 Control admin API，但不会超过直接访问 admin host 的能力。
- Panel 运行在 `__system__`，并在传输中经手 ops token，所以它的代码必须保持由平台拥有。绝不能把它部署到 tenant namespace：在那里，任何持有该 namespace token 的人都能替换它并收集运维者 token。
- `Sec-Fetch-Site` 不是 `same-origin` 的请求会在转发前被拒绝。再加上必须携带的自定义 token header，其它站点无法驱动这个 relay。
- 页面 CSP 只允许带 nonce 的 inline script 和 style，以及 same-origin `connect-src`，并设置 `frame-ancestors 'none'`。所有响应都发送 `nosniff`、`no-referrer` 和 `no-store`。脚本通过 `textContent` 和属性构建 DOM，从不使用 HTML 字符串，因此 namespace、worker 和日志内容无法注入 markup。

## Deployment / Rollout Notes

在 Control 已上线 `GET /namespaces` 之后，用 `ops` token 部署：

1. 在运维者域名（不是 platform domain）上选一个 host，并在 `__system__` 上声明。POST 会替换该 namespace 的整个 declared 集合，所以要带上 `GET /ns/__system__/hosts` 已返回的 host：

   ```bash
   curl -X POST "$CONTROL_URL/ns/__system__/hosts" \
     -H "x-admin-token: $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"hosts":["admin-panel.example.com"]}'
   ```

2. 把该 host 写入 `system-workers/admin-panel/wrangler.toml` 的 `routes`。
3. 设置 Control 的 public URL，然后部署：

   ```bash
   printf '%s' "$CONTROL_URL" \
     | wdl secret put --ns __system__ --worker admin-panel CONTROL_URL
   wdl deploy system-workers/admin-panel --ns __system__
   ```

`CONTROL_URL` 与 CLI 使用的 control URL 相同：一个经由 gateway `ADMIN_HOST` 到达 Control 的 `http(s)` URL；如果 edge 在某个 path prefix 下提供 Control（例如 `/_control`），可以带上该 prefix。`__system__` worker 拥有 private 和 public outbound，所以 in-cluster URL 也可以使用。页面用相对 URL 调用 relay，因此 edge 也可以在 path prefix 下提供 panel 本身，只要页面 URL 以 `/` 结尾。

`ops-observer` token 可以登录并浏览；Control 会以 403 拒绝它们的写操作，页面会显示该错误。

## Observability

Relay 无法连到 Control 时，worker 记录 `admin_panel_control_unreachable`（warn）。每个被转发的调用都会出现在 Control 自己的 request log 中。

## Tests That Protect This Module

- `tests/unit/admin-panel-worker.test.js`：CSP nonce、relay header allowlist、origin 固定、转发前拒绝，以及 inline script 的解析检查。
- `tests/unit/control-handlers-namespaces.test.js`，以及 `control-lib`、`control-index` 和 `auth-lib` 测试中关于 `/namespaces` route 和授权的用例。

## Known Constraints And Non-Goals

- 不支持从浏览器 deploy；打包仍由 CLI 负责。
- 不支持删除 namespace：Control 没有这个操作。
- Worker-level secret、D1 query 和 migration、R2 object、AI provider、workflow 和 token 暂未进入 panel；请使用 CLI。
- 多 worker log tail 断线后无法 resume，与 CLI 相同。
