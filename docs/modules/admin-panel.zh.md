# Admin Panel

## Purpose

Admin panel 是面向运维者的浏览器 UI，覆盖 Control API：全局层面是 namespace、token 和 route reload；每个 namespace 内是资源 overview、worker 及其 version、version 配置、secret 和 Durable Object、带 SQL console 的 D1 database、R2 object、KV 数据、queue backlog、cron trigger、Workflows、AI provider、namespace secret、declared host 和 live log tail。它只是 Control API 的 client，自身不持有任何权限：每个操作都由 Control 根据运维者登录时提供的 token 授权。

## Current Implementation

Panel 是可选的 `__system__` worker `system-workers/admin-panel/`：

- `src/panel.js` 在 `GET /` 上返回页面，并把 `/api/<path>` 转发到 `<CONTROL_URL>/<path>`。
- `ui/index.html` 是页面骨架和唯一的 inline style block。`ui/core.html`、`ui/workers.html`、`ui/data.html`、`ui/platform.html` 和 `ui/resources.html` 各含一个 inline script。`src/index.js` 把这六个文件都作为 Text module 导入，`assemblePage()` 在骨架的 `<!--panel:scripts-->` 标记处拼入这些 script。CLI 按文件扩展名判断上传 module 的类型，并把每个 `.js` 文件当作 ES module 上传，所以浏览器代码放在 `.html` 文件里。
- `core.html` 负责 DOM builder、Control client、dialog、sidebar 和 hash router。各 view script 在 `VIEWS` 中为每个 route 注册 renderer；sidebar 按 `NS_SECTIONS` 的顺序和分组列出 namespace 下的各 section，worker 页面和 database 页面分别按 `WORKER_SECTIONS` 和 `DATABASE_SECTIONS` 渲染各个 block。新增一个 section 只需要一条列表项和一个 renderer。`#/ns/<ns>` 打开 namespace 的 Overview，`#/ns/<ns>/workers/<name>/<section>` 会把 worker 页面滚动到该 section。

页面以 dashboard 模式遵循 Frost 设计语言，并翻译成普通 CSS：inline style 按值照搬 Frost 的双主题 token、组件 class 和 terminal 调色板，再加上面板自身的布局。页面跟随 `prefers-color-scheme`，除非 `<html>` 带有 `data-theme="light"` 或 `data-theme="dark"`；页面自身不设置主题。字体族只命名不加载，因此在 CSP 下回退到系统字体。状态色只标记状态：active version、已设置的 credential 和已应用的 migration 为 ok；部分数据、待应用的 migration 和缺失的 credential 为 warn；失败和破坏性操作为 danger。视图加载失败显示为页面级 notice，section 读取或行操作失败显示为其 block 下方的 error text，成功但没有可见效果的变更用 toast 确认，不可用的值显示为淡色 `–`。D1 SQL 编辑器、日志 tail、KV value 和 JSON 输出使用 Frost 的 terminal surface，在两种主题下都是深色。当前视图有读取在进行时页面处于 busy 状态：内容变暗，刷新图标旋转。刷新以及变更后的重新加载会保留当前视图，直到新的渲染拿到数据；较新的渲染总会替换较旧的渲染。布局是全宽 dashboard 加左侧 sidebar，宽度低于 1024px 时 sidebar 变成抽屉；低于 640px 时页面级 surface 贴边显示，宽表格在自身容器内横向滚动。

页面通过 `GET /whoami` 登录，并把 token 保存在 `sessionStorage` 中，因此只在当前 tab 内有效，关闭 tab 即清除。`whoami` 返回的 principal 决定 sidebar 的全局项：`ops` 能看到 Namespaces、Tokens 和 Reload；`ops-observer` 能看到 Namespaces；绑定 namespace 的 token 直接进入自己的 namespace。各视图：

| 视图 | Control 调用 |
|---|---|
| Namespaces | `GET /namespaces` |
| Tokens | `GET` / `POST /auth/tokens`、`DELETE /auth/tokens/<id>` |
| Reload | `POST /reload` |
| Overview | `GET /ns/<ns>/workers`、`.../d1/databases`、`.../r2/buckets` 和 `.../workflows`（读取所有分页，最多 20 页）、`.../kv`、`.../queues`、`.../ai/providers`、`.../secrets`、`.../hosts`，以及对每个 active version 调用 `GET .../worker/<name>/versions/<v>` |
| Workers | `GET /ns/<ns>/workers` |
| Worker | `GET .../worker/<name>/versions`、`GET .../versions/<v>`、`POST .../promote`、`DELETE .../versions/<v>`、`GET .../secrets`、`PUT` / `DELETE .../secrets/<KEY>`、`GET .../durable-objects?cursor=`、先 `POST .../delete?dry_run=1` 再 `POST .../delete` |
| D1 | `GET` / `POST /ns/<ns>/d1/databases`、`DELETE .../<db>`、`POST .../<db>/query`、`GET .../<db>/migrations`、`POST .../<db>/migrations/status` |
| R2 | `GET /ns/<ns>/r2/buckets`、`GET .../<bucket>/objects?prefix=&delimiter=/&cursor=`、`HEAD` / `GET` / `DELETE .../objects/<key>` |
| KV | `GET /ns/<ns>/kv`、`GET .../kv/<id>/keys?prefix=&cursor=`、`GET .../kv/<id>/value?key=` |
| Durable Objects | `GET /ns/<ns>/workers`，再对每个 active worker 调用 `GET .../worker/<name>/durable-objects?limit=1` |
| Queues | `GET /ns/<ns>/queues` |
| Cron | `GET /ns/<ns>/workers`，再对每个 active version 调用 `GET .../worker/<name>/versions/<v>` |
| Workflows | `GET /ns/<ns>/workflows`、`GET .../<worker>/<workflow>/instances`、`GET .../instances/<id>?includeSteps=true`、`POST .../instances/<id>/{pause,resume,restart,terminate}` |
| AI | `GET /ns/<ns>/ai/providers`、`PUT` / `DELETE .../providers/<name>`、`PUT .../providers/<name>/credential`、`GET /ns/<ns>/ai/models` |
| Secrets | `GET /ns/<ns>/secrets`、`PUT` / `DELETE /ns/<ns>/secrets/<KEY>` |
| Hosts | `GET` / `POST /ns/<ns>/hosts` |
| Logs | 以流式 SSE `fetch` 调用 `GET /ns/<ns>/logs/tail?worker=...` |

整 worker 删除总是先展示 dry-run 影响，并要求输入 worker 名称确认。只要 dry run 报告 blocker，就拒绝继续。删除 D1 database 同样要求输入其名称。新签发 token 的明文只在一个带复制操作的 dialog 中显示一次。Promote 或删除 version 会重新加载整个 worker 页面，因为配置和 Durable Object 都跟随 active version。

Overview 是一组 Frost stat row，每个资源类别一个计数，其标签链接到对应 section。计数并行加载；读取失败的类别显示淡色 `–`，错误放在 tooltip 中，并由一条 notice 列出所有不可用的类别。Durable Object class 和 cron trigger 来自 active version 的配置，最多同时读取六个（Cron 和 Durable Objects 视图共用这个上限），所以只要有任一 active 配置读取失败，这两个计数就不可用。Worker 页面的 Config section 默认显示 active version（没有 active version 时显示最新保留的 version），并可切换到任一保留的 version。选中非 active version 时与 active version 比较：不同的字段和行加粗，只存在于 active version 的行加删除线，section 标题处给出差异数量。Binding 的目标链接到对应的 D1 database、R2 bucket、KV namespace、queue、Durable Object section 或 service worker。Durable Objects section 只在 active version 绑定了 class 时出现，并用 Control 的 cursor 分页浏览 best-effort 的 object registry。由 active bundle 汇总的读取（`/kv`、`/queues`）在遇到 503 `active_bundles_changed` 时重试一次。

D1 console 发送 SQL、mode（`all`、`raw`、`run` 或 `exec`）和可选的 JSON params，并把 object 结果或 column/row 结果渲染成表格。Migration status 读取运维者选择的 `.sql` 文件，按 CLI 处理 migrations 目录的方式命名并计算 checksum（文件文本的 SHA-256），因此 status 比较的是同一套标识。R2 浏览每次列出一层以 `/` 分隔的目录，并用 Control 的 cursor 分页；下载时用 token header 获取 object，再通过一个短时有效的 object URL 保存。KV key 列表无序，可能返回带 cursor 的空页，所以首次加载会沿 cursor 读取直到拿到 key，cursor 变为 `null` 之前一直保留 More；prefix 过滤条件在当前 tab 内记住。KV value 能按 UTF-8 解码时显示为文本（能解析为 JSON 时格式化显示，最多前 256 KiB），否则显示前 4 KiB 的 hex dump，同时显示 `x-wdl-kv-metadata` 中的 metadata；下载与 R2 走同样的 object URL 路径。

## Interfaces

- `GET /`：返回页面，每个响应使用新的 CSP nonce。
- `/api/<path>`：以相同 method、query 和 body 转发到 Control。只转发 `x-admin-token`、`content-type`、`accept` 和 `last-event-id`；响应只带回 `content-type`、`x-request-id` 和 KV value 的 metadata header `x-wdl-kv-metadata`，`HEAD` 响应另外带回 R2 object metadata header：`content-length`、`etag`、`last-modified`、`content-disposition`、`content-encoding`、`content-language` 和 `x-amz-meta-*`。`HEAD` 响应没有 body，所以这些 header 不会与 relay 转发的字节不一致。object 自己的 `cache-control` 和 `expires` 改名为 `x-wdl-object-cache-control` 和 `x-wdl-object-expires` 返回，relay 自己的 `no-store` 因此始终生效。不跟随上游 redirect。
- Relay 错误是 JSON `{ error, message }`：401 `missing_admin_token`、403 `cross_site_request`、503 `control_url_not_configured` 和 502 `control_unreachable`。其它响应都来自 Control 本身。

## Security Boundaries

- Relay 不是授权层。Control 对每个请求都按转发来的 token 授权，与 CLI 完全相同。能访问 panel host 的人就能访问 Control admin API，但不会超过直接访问 admin host 的能力。
- Panel 运行在 `__system__`，并在传输中经手 ops token，所以它的代码必须保持由平台拥有。绝不能把它部署到 tenant namespace：在那里，任何持有该 namespace token 的人都能替换它并收集运维者 token。
- `Sec-Fetch-Site` 不是 `same-origin` 的请求会在转发前被拒绝。再加上必须携带的自定义 token header，其它站点无法驱动这个 relay。
- 页面 CSP 只允许带 nonce 的 inline script 和 style，以及 same-origin `connect-src`，并设置 `frame-ancestors 'none'`。所有响应都发送 `nosniff`、`no-referrer` 和 `no-store`。脚本通过 `textContent` 和属性构建 DOM，从不使用 HTML 字符串，因此 namespace、worker、日志、SQL 结果、object metadata、var，以及 KV key、value 和 metadata 内容都无法注入 markup。下载使用由已获取字节创建的 `blob:` object URL，从不使用携带 token 的 URL。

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

`ops-observer` token 可以登录并浏览；Control 会以 403 拒绝它们的写操作、R2 object body 和 KV value 读取，页面会显示该错误。

## Observability

Relay 无法连到 Control 时，worker 记录 `admin_panel_control_unreachable`（warn）。每个被转发的调用都会出现在 Control 自己的 request log 中。

## Tests That Protect This Module

- `tests/unit/admin-panel-worker.test.js`：style 和每个 script 片段上的 CSP nonce、按 `src/index.js` 导入的 module 拼装页面、每个 script 的解析检查和 HTML 字符串禁用检查、relay header allowlist（包括仅 `HEAD` 返回的 object metadata 和 KV value metadata）、origin 固定，以及转发前拒绝。
- `tests/unit/control-handlers-namespaces.test.js`，以及 `control-lib`、`control-index` 和 `auth-lib` 测试中关于 `/namespaces` route 和授权的用例。

## Known Constraints And Non-Goals

- 不支持从浏览器 deploy；打包仍由 CLI 负责。
- 不支持删除 namespace：Control 没有这个操作。
- D1 migration 只能列出和检查，不能 apply；apply 仍由 CLI 负责。
- Panel 不支持 R2 上传或创建 bucket、KV 或 queue 写入、创建 Workflow instance，也不签发 delegated token。
- KV namespace 和 queue 是 active worker 声明的那些，与 Control 的列表一致；只有存储数据的 KV id 可以通过 URL（`#/ns/<ns>/kv/<id>`）打开。Durable Object 计数来自 best-effort registry，可能漏掉 object。KV 过期时间不显示，因为 Control 不返回它。
- Namespace 切换器提示的是 `GET /namespaces` 返回的 namespace；只有 KV、R2 object 或 token 状态的 namespace 不在列表中，但可以手动输入。
- 多 worker log tail 断线后无法 resume，与 CLI 相同。
