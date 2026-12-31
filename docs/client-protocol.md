# dsh-moss-concertante 远程客户端协议（v1）

## 适用范围、协议版本与术语

本文是插件自建远程接入网关 `src/gateway/` 的**公开协议契约**，面向 Android 原生客户端与桌面本地音频入口，同时作为 Host 侧实现的对照规范。内部实现细节与排障记录不在本文范围内。

- 协议版本标识：`moss-concertante.v1`（WebSocket 子协议名）。
- 网关是插件自己的 `node:http` + `ws` 服务器，**不经过 DSH WebServer**，也不直接连接 MOSS；它只通过一组 Host 侧端口与管理器交互。
- 接入方式是 **Tailscale WireGuard 加密链路 + 插件令牌**；网关不提供 HTML 页面、不启用 CORS、不使用 Cookie，也不接受 URL 查询参数里的长期令牌（唯一例外是仅回环可用的 `?ticket=`，见 §2.3）。
- 桌面端的状态、设置、会话选择、凭据管理等控制面走 DSH `connection.rpc` 的 owner-only 通道 `/moss-concertante`，不经过本网关。网关只承担远程音频、远程通话控制与交互/凭据推送。
- 只读语音状态流（语义 `phase`、进程内订阅、本机 owner-only SSE `/api/moss-concertante/events` 与网关只读 `GET /events`）另有独立契约，见 [voice-status.md](./voice-status.md)；它不改变本文的 RPC 与 `/audio` 协议。

### 三端职责边界

| 角色 | 负责 | 不负责 |
| --- | --- | --- |
| Host 插件（DSH 侧，`src/`） | 唯一的全局 MOSS 通话与上游连接、会话白名单与目标选择、任务委派/执行/回执、交互裁决（与 PC 双端竞速）、凭据保存、播放生命周期兜底（`playedRun` 宽限代发）、通话记录与诊断落盘 | 远程 HTTP/WS 细节、令牌签发与校验、下行背压 |
| 远程网关（`src/gateway/`） | 监听（回环必听 + 可选显式 Tailscale 地址）、认证/吊销/限流、全部 HTTP 端点与 `/audio` WS、帧校验、握手快照与重连补发、下行背压与丢帧、每连接静音与上行音源仲裁、`client-diagnostics` 白名单透传 | 会话选择、设置修改、MOSS 上游通信、凭据明文读取、审批决策 |
| 客户端（Android `android/` / 桌面本地音频 `client/audio.ts`） | 采集与 PCM16 编码、按帧 `sampleRate` 播放、真实播放回执与打断、交互应答、凭据录入、音频焦点策略、令牌安全存储 | 直接连接 MOSS、决定审批结果、读取凭据明文、绕过快照/白名单 |

### 术语

| 术语 | 含义 |
| --- | --- |
| 设备令牌（device token） | `kind:'device'` 的长期令牌，用于常规 HTTP 与 `/audio`。 |
| 配对令牌（pairing token） | `kind:'pairing'` 的短期一次性令牌，只出现在配对二维码/配对内容里，只能用于 `POST /pairing/redeem`。 |
| audio ticket | 桌面本地音频用的短时一次性回环票据（`mlga_` 开头），只对回环对端有效。 |
| `connectionId` | 网关为每条 `/audio` 连接分配的编号（单调递增，仅本连接生命周期内有效）。 |
| `callEpoch` / `callId` | Host 的通话代际（每次全新开始通话递增）/ 通话记录 id。 |
| `runId` / `turnId` / `chunkId` | 一次助手音频回复 / 所属回合 / 音频块标识。 |
| `muted` / `explicitMuted` / `globalMuted` | 本连接有效上行静音 / 本连接用 WS `mute` 设置的显式静音 / 全局静音层。有效静音 = `globalMuted \|\| explicitMuted`。 |
| taint（不可完整播报） | 某 run 的音频被网关丢弃、解码/播放失败或客户端 pending 溢出，之后不再为该 run 发送 `playedRun`。 |

---

## 1. 监听地址与网络边界

| 网关配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `port` | `17862` | 端口可配置（1..65535）。 |
| `tailscaleEnabled` | `false` | 默认关闭；关闭时**只**监听回环。 |
| `tailscaleAddress` | `''` | 开启后必须显式填写本机 Tailscale 的 IP 字面量（IPv4 `100.x.y.z` 或 Tailscale IPv6），不带方括号、不带端口。 |
| `sourceAllowlist` | `[]` | 可选的源地址白名单；空数组表示不限制。 |

- **`127.0.0.1:<port>` 永远监听**。桌面设置页与本机调试可访问。
- `tailscaleEnabled=true` 时，网关用**第二个独立的 `http.Server`** 绑定 `tailscaleAddress:<port>`，两个监听共享同一套路由与 host 端口。
- **绝不做 `0.0.0.0` / `::` 通配监听**：`tailscaleAddress` 为通配符、主机名、带端口字符串或为空时构造直接抛错（`TypeError`/`RangeError`）。网关不会出现在局域网/公网接口上。
- 运行中的网关会报告实际监听地址（1 或 2 个监听）。
- Android 连接示例：`ws://100.x.y.z:17862/audio`（经 Tailscale 接口）。明文 `ws://` 只应存在于 Tailscale WireGuard 隧道内。
- 网关构造还支持可选的 `allowedOrigins`（Origin 白名单，供浏览器调用方做纵深加固）；未配置时不做 Origin 检查；带 Origin 的请求不在白名单内时 HTTP 与 WS 升级都返回 `403 forbidden-origin`。

### 源地址白名单

- 网关在认证**之前**比较 TCP 连接的 `remoteAddress` 与白名单，任一监听都生效；不匹配一律 `403 forbidden-source`（HTTP 与 WS 升级均如此）。
- 比较前会规范化：去空白/方括号/zone、转小写、IPv6 压缩规范化、IPv4 映射的 IPv6（`::ffff:127.0.0.1`）转成点分 IPv4。支持精确 IPv4/IPv6 地址，不支持 CIDR/通配符/主机名。
- **白名单非空时回环连接也必须匹配**（例如只填手机 Tailscale IP，本机回环也会被拒绝）。
- 只有直绑 Tailscale IP 时 `remoteAddress` 才是真实设备地址；经反向代理后通常是回环地址，此时白名单只作粗粒度加固。身份仍靠令牌 + Tailnet ACL。

---

## 2. 认证

### 2.1 令牌

- 所有令牌形如 `mlg_` + 32 字节随机数的 base64url（共 47 个字符），明文只在创建时返回一次；Host 只保存 sha256。每条记录带 `kind`：`'device'`（长期设备令牌，缺省）或 `'pairing'`（短期一次性配对令牌）。没有 `kind` 的旧记录读取时视为 `'device'`。
- **设备令牌（`kind:'device'`）**：由 `tokens.create`（默认 `kind:'device'`）或 `POST /pairing/redeem` 生成；**无固定过期**（不含 `expiresAt`），用于全部常规 HTTP 端点与 `/audio` WebSocket 认证。桌面设置页的已配对设备列表即可见条目，可按 `id` 单独吊销；吊销后手机的所有请求/连接立即失效（见 §2.4），必须重新扫码配对。`tokens.create` 接受可选正整数 `ttlMs` 使某枚设备令牌带 `expiresAt`（高级用法，默认不设）。每台设备建议独立令牌。
- **短期配对令牌（`kind:'pairing'`）**：仅由 `pairing.qrcode` 铸出，只出现在二维码/配对内容中。默认 TTL **15 分钟**（`900000` ms；owner 可在 `pairing.qrcode` 传 `ttlMs`，取值范围为 `60000..86400000` 的整数毫秒）。响应带 `expiresAt`（epoch 毫秒）、`ttlMs` 与 `redeemHint`（"扫码后手机将自动兑换为设备令牌"），记录本身带 `kind:'pairing'`、`expiresAt` 与供后续吊销的 `record.id`。**它只被 `POST /pairing/redeem` 接受，不用于任何其他 HTTP 端点或 WebSocket**。兑换成功后原配对记录立即标 `consumedAt` + `revokedAt`（同一时刻）作废，再次兑换返回 `410 already-consumed`。到期、被吊销或已消费的配对令牌一律拒绝；`tokens.list` 默认隐藏已吊销/已过期/已消费的记录（`includeRevoked:true` 仍可见全部字段）；令牌校验缓存不会把令牌缓存过其 `expiresAt`，兑换会立即递增吊销 epoch 并清缓存。设置页在二维码弹窗关闭/60 秒显示计时结束时按弹窗里的**配对 `record.id`** 调 `tokens.revoke`：兑换前关闭 → 配对令牌失效，之后兑换得 `401 invalid-token`；兑换后关闭 → 只命中已消费的旧配对记录（幂等），**不会误吊销新设备令牌**（设备令牌使用新 `record.id`）。
- `tokens.list` 每条返回令牌记录：`id`、`tokenHash`、`label`、`createdAt`、`kind`（`'pairing' | 'device'`），以及存在时的 `revokedAt`、`expiresAt`、`consumedAt`（设备令牌不含 `expiresAt`/`consumedAt`）。默认只列活跃记录；`includeRevoked:true` 返回全部（含已消费配对记录，带 `consumedAt` + `revokedAt`）。
- 二维码/剪贴板配对内容为 v1 JSON：

  ```json
  {"v":1,"host":"ws://100.64.1.2:17862","token":"mlg_<配对令牌>","label":"pairing-2026-12-20"}
  ```

  `v` 必须为 `1`；`host` 为显式 `ws://` 或 `wss://` 地址（客户端按 §10.5 的地址规则校验）；`token` 为令牌；`label` 为可选展示信息。整段配对内容（含 `host`、`token`、`label`）不超过 213 字节（二维码 version 10 / ECC-M 的字节模式容量）。
- 客户端应把**设备令牌**存入 Android Keystore 保护的存储（见 §10.4），不得写入日志、崩溃上报、URL 或通知；**配对令牌不要持久化**，只在扫码/粘贴结果的内存里保存到兑换完成。

### 2.2 HTTP 认证

除 `POST /pairing/redeem` 外，所有 HTTP 请求（包括未知路径、错误方法）都必须带**设备令牌**（`kind:'device'`）：

```http
Authorization: Bearer mlg_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
```

- 方案名 `Bearer` 大小写不敏感；令牌前后可有空格/制表符。
- 缺失、格式错误、未知、已吊销、已过期或**配对令牌** → **`401 Unauthorized`**（`error.code: "unauthorized"`），响应带 `WWW-Authenticate: Bearer realm="moss-concertante"`，响应体为错误包络（§3.2）。配对令牌在常规端点一律视为无效凭据，仅在兑换端点被接受。
- `403` 仅表示源地址不在白名单（在认证之前判断）。
- 每个 HTTP 请求都重新校验令牌（常量时间比较哈希），不使用 Cookie/Session/DSH 登录态。
- **唯一例外 `POST /pairing/redeem`**：只接受配对令牌本身作 Bearer（`Authorization: Bearer <配对令牌>`），不需要 owner 身份、Cookie 或设备令牌。该端点失败用 `401 invalid-token`（缺失/未知/过期/已吊销/拿设备令牌来兑换）或 `410 already-consumed`（已兑换过），详见 §2.5。

### 2.3 WebSocket 认证（`/audio`）

升级请求 `GET /audio` 需要下列方式之一（**设备令牌**或桌面本地音频 ticket）：

1. **优先（Android）**：请求头 `Authorization: Bearer <device-token>`。
2. **浏览器 fallback**：`Sec-WebSocket-Protocol` 中携带 `bearer.<token>`（或裸 `<token>` 作为子协议条目）。推荐客户端提供：

   ```text
   Sec-WebSocket-Protocol: moss-concertante.v1, bearer.<token>
   ```

   服务器在 `101` 响应中选择 `moss-concertante.v1`（若未提供该子协议则回显第一个条目）。这样浏览器原生 `WebSocket` 无需设置 Authorization 头。
3. **仅桌面本地音频（回环 audio ticket）**：运行 DSH 的本机 Web UI 经 owner-only RPC `audio.ticket` 领取短时一次性 ticket（`mlga_` + 32 字节随机数 base64url；默认 TTL 60 s，仅进程内存、不落盘、不记日志），再以 `Sec-WebSocket-Protocol: moss-concertante.v1, ticket.<ticket>`（或 `?ticket=<ticket>`）升级 `/audio`。ticket 只对回环对端（`127.0.0.0/8`、`::1`）有效：非回环连接携带 ticket 直接以 `403 ticket-loopback-only` 拒绝且不消耗该 ticket；回环对端首次出示即被消费（无论随后判定有效、过期或已用过）。ticket 认证的连接不绑定任何可吊销的长期令牌；远程连接仍必须使用 Bearer/子协议长期令牌。

规则：

- 长期令牌中 `Authorization` 头里的令牌只要有效就**优先且唯一**（忽略子协议与 ticket）；头里的令牌无效时不会回退到子协议 `bearer.<token>`，但回环连接仍可凭 ticket 认证。
- 长期令牌**绝不**从 URL 查询参数读取（`/audio?token=...` 会被忽略）；唯一的查询参数凭据是回环 ticket（`?ticket=`），且仅回环对端可用。
- **配对令牌不能用于 WebSocket**：`GET /audio` 带 `kind:'pairing'` 的令牌与无效令牌一样在升级前返回 `401 unauthorized`。手机必须先完成 `POST /pairing/redeem`，再用响应中的设备令牌升级。
- 握手失败在升级前返回普通 HTTP 响应（JSON 错误包络）：`401 unauthorized`、`403 forbidden-source`、`403 forbidden-origin`（配置了 Origin 白名单时）、`403 ticket-loopback-only`、`404 not-found`（路径不是 `/audio`）、`405 method-not-allowed`、`503 service-unavailable`（网关正在关闭）。
- 握手成功后，如果令牌在连接存续期间失效，服务器先发 `{"type":"error","code":"unauthorized",...}`，再以 **`4401`（reason `unauthorized`）** 关闭连接。

### 2.4 吊销与复查时机

- **HTTP**：每个请求认证一次，吊销后下一个请求立即 `401`。
- **WS 握手**：升级时认证一次；另外保存令牌哈希用于连接存续期间复查。
  - **吊销事件即时关闭**：Host 在吊销/移除令牌写盘后同步递增 revocation epoch，并把被吊销令牌的 sha256 通知网关；网关据此对**所有绑定该令牌哈希的已建立 WS** 立即发送 `{"type":"error","code":"unauthorized",...}`，再以 **`4401`（reason `unauthorized`）** 关闭。不配合关闭握手的对端在 1 秒宽限后被 `terminate`。
  - **入站每帧 epoch 比较**：每条入站帧（`audio`/`ping`/`played` 等）到达时先比较连接记录的 epoch 与当前 `revocationEpoch`；不一致（期间发生过任何令牌吊销/移除）就立即执行一次完整令牌校验，确认失效即发送 `unauthorized` 并 `4401` 关闭。epoch 未变时不做整轮哈希校验；仅当距该连接上次复查超过 `inboundTokenCheckIntervalMs`（默认 1000 ms）才照常复查一次。
  - **周期复查为兜底**：网关启动后每 `tokenRecheckIntervalMs`（默认 30000 ms）对所有已建立连接逐个校验令牌；空闲连接最迟约 30 秒被 `4401` 断开。
- 令牌校验自身抛错时：HTTP/握手按失败处理（401）；已建立连接不会因一次存储读错误被误断，会在下个周期重试。
- ticket 认证的回环桌面连接不关联 Host 保存的令牌记录，不参与上述吊销事件/epoch 比较/周期复查；其授权已在握手时一次性消费，连接随客户端主动关闭或网关关闭而结束。
- **配对令牌兑换即作废**：`POST /pairing/redeem` 成功时，Host 在同一次原子写盘里把配对记录标为 `consumedAt` + `revokedAt`、铸出新设备令牌，并在写盘后同步递增 revocation epoch（同时通知吊销监听器）。配对令牌的 `id` 与设备令牌的 `id` 不同；之后对旧配对 `id` 调 `tokens.revoke` 只影响那条已消费的配对记录。
- **设备令牌吊销**：桌面按设备令牌 `id` 调 `tokens.revoke` 后，HTTP 下一个请求立即 `401 unauthorized`；绑定该设备令牌的已建立 WS 立即 `unauthorized` + `4401` 关闭。手机需**重新扫码配对**（新配对令牌 → 新设备令牌）。
- **客户端动作**：把 `401`/`403`/`4401` 视为**不可自动重试**——`401`/`4401` 表示设备令牌失效或被吊销，需要用户重新扫码配对（或检查 Tailscale/白名单）；`403` 检查源地址白名单与 Tailscale。`POST /pairing/redeem` 的 `401 invalid-token` 表示配对令牌过期/已吊销/无效，`410 already-consumed` 表示它已被兑换过：两者都应提示用户重新扫码，**绝不要自动重放同一配对令牌**。
- **认证失败限流**：同一源地址在 `authFailureWindowMs`（默认 10 s）内认证失败达到 `authFailureLimit`（默认 30 次）后，冷却 `authFailureCooldownMs`（默认 10 s），期间一律 `429 too-many-requests` 并带 `Retry-After`（秒）。`POST /pairing/redeem` 同样适用，冷却期内有效配对令牌也会先被 429 拒绝且不被消费。

### 2.5 `POST /pairing/redeem` — 配对令牌一次性兑换设备令牌

手机扫码或粘贴配对内容后**立即**调用一次，用短期配对令牌换一枚无过期的设备令牌；之后所有重连只使用设备令牌，不再扫码。

```http
POST /pairing/redeem HTTP/1.1
Authorization: Bearer mlg_<配对令牌明文（来自二维码 payload.token）>
Content-Type: application/json   # 仅在带 body 时需要；无 body 时可省略

{}                               # body 可省略/空/{}；可选 {"label":"自定义设备名"}
```

- 认证：只用**配对令牌本身**作 Bearer；不需要 owner 身份/Cookie/设备令牌。源地址白名单、每源认证失败限流照常生效。
- 可选 body 字段：`label`（字符串，trim 后 1..128 码点、不含控制字符）。给定时覆盖新设备令牌的 label；省略/null 时继承原配对令牌的 label（同名替代）。非法 body/label → `400 bad-request`，令牌不被消费。
- 成功响应固定形状（设备明文**仅在此处返回一次**，Host 只存 sha256；不返回 `tokenHash`、不返回旧配对记录、不回显配对令牌）：

  ```json
  {
    "ok": true,
    "token": "mlg_设备令牌明文",
    "record": { "id": "新设备记录UUID", "label": "原配对label或覆盖值", "kind": "device", "createdAt": 1800000000000 },
    "expiresAt": null
  }
  ```

- `record.id` 是**新的** UUID，与原配对 `record.id` 不同；`record.kind` 恒为 `"device"`；`record` 仅含 `id`/`label`/`kind`/`createdAt` 四个字段；`expiresAt` 恒为 `null`（设备令牌无固定过期）。
- 原子语义：校验配对令牌有效（`kind:'pairing'`、未吊销、未过期、未消费）→ 铸新设备令牌（同 label、无 `expiresAt`、新 `id`）→ 原配对记录标 `consumedAt` + `revokedAt`（同一时刻）→ 一次原子写 `tokens.json` → 清缓存/关闭绑定旧配对令牌的连接 → 返回设备明文。并发重复兑换只有一个成功，其余 `410`。
- 失败（均为错误包络 `{"ok":false,"error":{"code","message"}}`）：

  | HTTP | `error.code` | 何时 | 客户端动作 |
  | --- | --- | --- | --- |
  | `401` | `invalid-token` | 缺失/非 Bearer/未知配对令牌、已过期、已被吊销（如二维码弹窗已关闭）、拿设备令牌来兑换（含旧记录） | 提示重新扫码；不要重放（计入每源失败限流） |
  | `410` | `already-consumed` | 该配对令牌已经兑换过（重放/重复提交）；**不会**再铸新设备令牌，也不影响已发出的设备令牌 | 不要重试同一令牌；若本机未保存到设备令牌则重新扫码 |
  | `400` | `bad-request` | body 非 JSON 对象、`label` 非字符串/为空/超长/含控制字符、JSON 解析失败 | 修正请求；令牌未消费，可立即重试 |
  | `405` | `method-not-allowed` | 非 `POST` 访问 `/pairing/redeem`（须先通过设备令牌认证；带 `Allow: POST`） | 改用 POST |
  | `415` | `unsupported-media-type` | 带 body 但 Content-Type 非 `application/json` | 修正 Content-Type；令牌未消费 |
  | `413` | `payload-too-large` | body 超过 1 MiB | 去掉 body |
  | `429` | `too-many-requests` | 同一源地址认证失败次数达到限流预算；带 `Retry-After`（秒）。**有效配对令牌在冷却期内也会先被 429 拒绝且不被消费** | 按 `Retry-After` 退避，不要暴力重试 |
  | `503` | `service-unavailable` | 网关正在关闭 | 退避重试 |

- 令牌生命周期小结：`pairing.qrcode` 铸出 `kind:'pairing'`（有 `expiresAt`，默认 15 分钟）→ 手机扫码 `POST /pairing/redeem` → 得到 `kind:'device'`（无固定过期、新 `id`、同 label、默认在桌面设备列表显示）→ 原配对记录 `consumedAt`+`revokedAt` 隐藏（`includeRevoked:true` 审计可见）→ 手机用设备令牌连接/重连 → 桌面吊销设备令牌后手机 `401`/`4401`，需重新扫码。配对令牌除兑换外不能访问任何端点；设备令牌不能用于兑换。

---

## 3. HTTP 接口

通用约定：

- 基础 URL：`http://<tailscale-ip>:17862` 或 `http://127.0.0.1:17862`（桌面本机）。
- 除只读 SSE `GET /events`（见 §3.1 与 [voice-status.md](./voice-status.md) §4.2）外，所有响应均为 `application/json; charset=utf-8`，并带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。**不发送任何 CORS 响应头**；浏览器跨源直接调用 HTTP API 会被预检拦截。
- 除 `POST /pairing/redeem` 外，所有 `POST` 必须带 `Content-Type: application/json`（可带 `; charset=utf-8` 参数）；否则在读取 body 前直接 `415 unsupported-media-type` 并关闭连接。`POST /pairing/redeem` 的请求体可完全省略（不要求 Content-Type）；带 body 时须为 `application/json` 的 JSON 对象（`{}` 或 `{"label":"..."}`），非 JSON 对象/非法 label → `400 bad-request` 且**不消费**配对令牌；Content-Type 明确非 JSON → `415`，超长 → `413`。
- 请求体上限：`POST /credentials` 为 **64 KiB（65536 字节）**；其余 POST 为 **1 MiB（1048576 字节）**。超过返回 `413 payload-too-large` 并关闭连接（不读取/不回显 body）。body 为空时，`/control/interrupt`、`/control/call.start`、`/control/call.stop` 与 `POST /pairing/redeem` 按空对象处理，其余 POST 按 JSON 解析失败/请求无效处理。
- `GET` 请求不应带 body，也不需要 Content-Type。
- 方法不匹配返回 `405 method-not-allowed` 并带 `Allow` 头；未知端点（已认证后）返回 `404 not-found`。
- **HTTP 连接语义**：所有一次性响应默认带 `Connection: close`，服务器在响应后真正关闭连接；**例外是成功的 `GET /state`（200）**保留 keep-alive（供诊断/外部轮询；Android 与桌面浮层均不用它轮询），以及 **`GET /events`（200）**这一 SSE 长连接（`Connection: keep-alive`、无 `Content-Length`，在连接/吊销/网关 dispose 前持续发送帧）。客户端不得复用已关闭的连接。
- 网关无状态；所有 HTTP 结果都实时读写 host 端口。

### 3.1 端点表

| 方法与路径 | 认证 | 请求体 | 成功响应 |
| --- | --- | --- | --- |
| `GET /state` | Bearer | 无 | `200 {"state": CallState, "globalMuted": boolean, "mutedConnections": {"<connectionId>": boolean}}`（`mutedConnections` 为**有效**静音汇总，仅此显式查询/诊断返回） |
| `GET /events` | Bearer（设备令牌；无回环豁免，不接受 audio ticket） | 无 | `200 text/event-stream; charset=utf-8`：只读语音状态 SSE（首帧 `snapshot`，之后 `delta`；`event: voice` + `id: <seq>` + `data: VoiceActivityEvent`；每 15 s 心跳 `: ping`；有界队列 64 + 溢出补最新快照；周期重验、吊销即关）。契约与生命周期见 [voice-status.md](./voice-status.md) §4.2 |
| `GET /interactions` | Bearer | 无 | `200 {"interactions": InteractionRequest[]}` |
| `POST /interactions/:id/answer` | Bearer | `InteractionAnswer`（见 3.3） | `200 {"ok":true,"requestId":"...","accepted":true}` |
| `POST /credentials` | Bearer | `{"ref","value","allowBackendModelRead"?}` | `200 {"ok":true,"ref":"...","configured":true}` |
| `POST /control/mute` | Bearer | `{"muted": boolean}` | `200 {"ok":true,"muted": boolean, "scope":"all"}`（设置/清除**全局静音层**：作用于当前与未来连接，不清除每连接显式静音） |
| `POST /control/interrupt` | Bearer | `{}` 或空 body（仍须带 JSON Content-Type） | `200 {"ok":true}` |
| `POST /control/call.start` | Bearer | `{}` 或空 body（可选 `{"sessionId":"..."}`） | `200 {"ok":true,"state": CallState,"alreadyActive": boolean,"callEpoch"?: number,"callId"?: string}` |
| `POST /control/call.stop` | Bearer | `{}` / 空 body，或 `{"stopHost": true,"expectedEpoch"?: number}` | `200 {"ok":true,"stopped": boolean,"reason"?: "epoch-mismatch","state": CallState,"callEpoch"?: number}` |
| `POST /pairing/redeem` | **配对令牌 Bearer**（`kind:'pairing'`；不接受设备令牌/owner 凭据） | 可省略/空/`{}`/`{"label"?: "..."}` | `200 {"ok":true,"token":"mlg_...","record":{"id":"...","label":"...","kind":"device","createdAt": number},"expiresAt": null}` |

> 端点表中未特别标注的 `Bearer` 一律指**设备令牌**（`kind:'device'`，含无 `kind` 的旧记录）。配对令牌只在 `POST /pairing/redeem` 被接受；拿它访问其它任何 HTTP 端点或 WS 都是 `401`。

### 3.2 通用错误包络

```json
{ "ok": false, "error": { "code": "interaction-not-pending", "message": "人类可读说明" } }
```

客户端必须按 `code` 分支处理；`message` 为中文说明，可能调整，不可用于程序判断。

### 3.3 端点详解

#### `GET /state`

返回建立连接/请求时刻的通话生命周期状态（每次实时调用 host）：

```json
{ "state": "attached", "globalMuted": false, "mutedConnections": { "1": true, "2": false } }
```

`mutedConnections` 是当前所有已打开 `/audio` WS 连接的**有效静音状态**（`globalMuted || 该连接显式 mute`；key 为连接 id 的字符串形式，取自该连接 `state` 帧里的 `connectionId`；没有连接时为 `{}`）。HTTP 本身无连接身份，所以不返回单个"本连接的 muted"；客户端以自己 WS `state` 帧中的 `muted` 为准（§4.2）。WS `state` 广播**不携带**这张全量连接表；需要汇总时显式调用 `GET /state` 或看 Host 诊断。

`state` 取值（`CallState`）：

| 值 | 含义 |
| --- | --- |
| `idle` | 没有进行中的通话。 |
| `connecting` | 正在连接/附着 MOSS 会话。 |
| `attached` | 已附着，通话进行中。 |
| `paused` | 服务端待机（如 `wake_policy: "speech"` 的待机态）。 |
| `reconnecting` | 上游断线，正在退避重连；重连后 `session.update`/`media.configure` 重新下发失败并处于退避重试期间**也**是 `reconnecting`（`recoverable: true`，不是终态）。 |
| `offline` | 上游离线/不可达。 |
| `error` | 通话处于终态错误（连接致命错误、首次连接/前置失败）；详见桌面端日志/状态。重连后的配置退避失败不再进入 `error`。 |

**`state` 帧的扩展字段**：真实 Host 发出的 WS `state` 帧（含重连快照）附带 `callEpoch: number`（单调递增的通话代际，每次全新开始通话 +1）、`callId: string | null` 与 `recoverable: boolean`；`POST /control/call.start` / `POST /control/call.stop` 的响应也带 `callEpoch`（可能带 `callId`）。`recoverable: true` 仅表示当前是**可恢复的进行中状态**（如重连后重新配置失败、正在退避重试的 `reconnecting`），客户端**不得**把它当作远端挂断或终态错误去清理通话/停止采集；只有 `idle`（且本机已进入 live 后）或 `offline` 才是挂断终态。旧 Host 不带这些字段时按旧语义处理。

#### `GET /interactions`

返回当前等待 owner 回答的交互请求快照：

```json
{ "interactions": [ InteractionRequest, ... ] }
```

`InteractionRequest`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `requestId` | string | Host 分配的稳定请求 id（用于应答/关闭弹窗）。 |
| `kind` | `"question"` \| `"approval"` | 普通提问或工具审批。 |
| `sessionId` | string | 发起交互的目标 DSH 会话。 |
| `toolName` | string? | 审批对应的工具名（审批通常有；提问可能没有）。 |
| `payload` | unknown | **原始** DSH questions / approval 对象（不是 MOSS 转述）。客户端按 `kind` 渲染原始问题与选项、或原始工具名/参数摘要。 |
| `intent` | object? | 意图审批（CUA 应用访问 / plan-review）的固定语义标签，见下。 |
| `createdAt` | number | epoch 毫秒。 |

网关不解释/改写 `payload`；它的 schema 由 DSH 决定，Host 负责校验应答与原始问题的匹配性。

#### `POST /interactions/:id/answer`

- `:id` 是 `requestId` 的 URL 编码路径段（网关做一次 `decodeURIComponent`，例如 `req%3A1` → `req:1`）。
- 请求体就是应答（`InteractionAnswer`）。普通提问：

  ```json
  {
    "kind": "question",
    "answers": [
      { "id": "q1", "selected": ["选项A"], "custom": "可选补充文本" }
    ]
  }
  ```

  - `answers[].id`：非空字符串，对应原始问题 id。
  - `answers[].selected`：字符串数组（多选用；单选为单元素数组；可为空数组）。
  - `answers[].custom`：可选字符串（自由文本/补充）。

- 审批（只能是明确批准一次或拒绝；不能从远程发送 `cancelled`/`unavailable`）：

  ```json
  { "kind": "approval", "outcome": "allowed-once" }
  ```

  ```json
  { "kind": "approval", "outcome": "rejected" }
  ```

- **意图审批（CUA 应用访问 / plan-review）**：DSH 的 `AskUserQuestionItem.intent.kind==='approval'|'plan-review'` 请求由 Host 统一以 `kind:'approval'` 下发（`forwardedToMoss:false`，MOSS 不可代答），`req.intent` 携带 `{kind, approve, reject, remember?, subject?, display?, valid?}`。客户端**只能**发固定语义应答，不得提交普通问题选项文本（如 `Always allow`）：
  - `{ "kind":"approval", "outcome":"allowed-once"|"rejected", "remember"?:true }`——`remember:true` 仅在 `intent.remember` 非空时合法，映射到原始"始终允许/始终拒绝"标签；
  - 或 `{ "kind":"approval", "decision":"approve"|"reject"|"remember-approve"|"remember-reject" }`（Host 映射回原始标签）。
  - 任何 `{answers:[含普通选项]}` 或缺少固定 outcome/decision 的审批应答一律被拒（`400 invalid-answer` / Host `approval-required`），不会授予持久权限。`intent.valid===false`（标签未齐）时仅本地 PC 分支可答。
- 网关只校验**形状**（字段类型、审批 outcome 闭集）。答案是否满足题目 schema（每个问题恰好一项、选项合法等）由 Host 校验；不满足时 host 返回未接受 → 网关回 `409 interaction-not-pending`。
- 规范形式带 `kind`。为兼容简化客户端，`kind` 省略时网关会从 `answers` 推断为 `question`、从 `outcome` 推断为 `approval`；显式给出 `kind` 时以它为准并严格校验对应形状。推荐始终显式携带 `kind`。
- 普通提问的 `selected:[]` 且无 `custom`（DSH timed 提问的合法 skipped）仅当该请求来自 timed wait 时被 Host 接受；非 timed 的空答案仍按 schema 拒绝。
- `200` 表示 Host 接受且该请求在受理时仍 pending。网关随后向所有 WS 客户端广播一次 `interactionResolved`（与 Host 自己的 resolved 回调去重）。
- `409 interaction-not-pending`：请求未知、已被 PC/其他客户端/本端先答、或答案不符合题目 schema。**迟到/重复应答绝不会二次生效**；客户端收到 409 应关闭/禁用对应弹窗。
- `400 invalid-answer`：形状不合法（含 `kind` 非 question/approval、审批 outcome 不在闭集、answers 字段类型错等）。
- 其他：`400 invalid-json`/`bad-request`、`415`、`413`、`405`、`500 internal`（Host 抛错）。

#### `POST /credentials`

把用户凭据保存到 Host 的 DSH credentials（值只写不读）：

```json
{
  "ref": "MY_SECRET",
  "value": "实际机密值",
  "allowBackendModelRead": false
}
```

| 字段 | 规则 |
| --- | --- |
| `ref` | 必填字符串，匹配 `^[A-Za-z_][A-Za-z0-9_]*$`，长度 ≤128。 |
| `value` | 必填字符串，非空且不是纯空白，长度 ≤8192 字符。网关不 trim/不改写值。 |
| `allowBackendModelRead` | 可选布尔；省略则不传（由 Host 沿用默认/现有开关）。`true` 表示用户显式允许后端 DSH 模型读取该明文，属于高风险 opt-in（明文会进入模型上下文/会话日志/提供方日志）。UI 必须给出明确警告并单独确认。MOSS API Key 等 Host 禁止的 ref 会在 Host 侧被拒绝。 |

响应固定为：

```json
{ "ok": true, "ref": "MY_SECRET", "configured": true }
```

- **绝不回显、记录或推送 `value`**：成功响应不包含 `value`，也不复制 Host `setCredential` 的返回值；凭据不经过 WS 下行，不进入日志/通话记录/转写。
- 失败：
  - Host 抛出带合法 `code`（`^[a-z0-9][a-z0-9-]{0,63}$`，如 `save-failed`、`moss-key-not-allowed`、`invalid-ref`）的错误 → `400`，`error.code` 为该 code，`error.message` 截断到 300 字符且其中出现的本次 `value` 会被替换为 `***`。
  - 无合法 `code` 的错误 → `500 credential-save-failed`，消息固定为通用文案"凭据保存失败"，不泄漏内部细节。
- 客户端保存后应立即从输入控件/内存清除明文，只显示 configured/masked 状态。

#### `POST /control/mute`

```json
{ "muted": true }
```

**显式全局静音层**（与 WS `mute` 帧的每连接显式静音是两层）：`true` 把网关的全局层置为静音，作用于**当前所有已打开连接以及之后新建/重连的连接**（新连接 `state` 快照的 `muted` 即为 `true`、`globalMuted:true`、`explicitMuted:false`）；`false` 只清除全局层。它也会更新旧版 RPC/UI 使用的全局静音标志，RPC `call.mute` 返回 `{"muted": boolean, "scope":"all"}`。**全局层解除绝不能清除任何连接通过 WS `mute` 帧设置的显式静音**；连接有效上行静音 = `globalMuted || explicitMuted`。`muted: true` 表示上行被网关丢弃并计入 `droppedByMute`，并不会挂断通话。状态广播更新 `state{globalMuted, explicitMuted, muted}`；汇总只在 `GET /state` 与诊断里。桌面/Android 的"本机静音"请用各自 WS 连接的 `mute` 帧（§4.3）。

#### `POST /control/interrupt`

打断当前播放/实现 barge-in：请求 Host 打断当前输出。body 为 `{}` 或空（仍须 `Content-Type: application/json`）；其它 JSON 非对象值（数组、字符串、数字）→ `400 bad-request`。响应 `{"ok":true}`。

> 该 HTTP 端点**不携带已播毫秒**。若需要向 Host 精确上报"打断前已播了多久"，用 WebSocket 的 `interrupt` 帧（带 `playedMs`/`runId`/`turnId`，见 §4.3）。

#### `POST /control/call.start`

从远程客户端（手机）开始通话：请求 Host **建立或加入 Host 全局唯一的 MOSS 会话**。这是手机"开始通话"的第一步：只有该请求成功且 `state` 为 live 状态后，客户端才启动本地麦克风采集与播放；仅有 WebSocket/麦克风连接不代表通话已建立。

- 请求体：`{}` 或空 body（仍须带 `Content-Type: application/json`）；可选 `{"sessionId": "..."}`（非空字符串，原始长度 ≤512 字符，trim 后透传给 Host 作为上一次 MOSS 会话的续接提示）。
- 幂等：Host 已有会话（`connecting` / `attached` / `paused` / `reconnecting`）时不会另起第二个 MOSS 会话，直接返回当前快照并令 `alreadyActive: true`；Host 为 `idle` / `error` / `offline` 时由本请求启动新会话，`alreadyActive: false`。
- Host 在应答前会等待通话建立完成（连接 MOSS 可能需要数秒到数十秒）；客户端应使用较长的读超时（Android 客户端为 75 s）。
- 成功响应：

  ```json
  { "ok": true, "state": "attached", "alreadyActive": false, "callEpoch": 3, "callId": "call-..." }
  ```

  `state` 为应答时刻 Host 的 `CallState`。客户端只有在 `state ∈ {connecting, attached, paused, reconnecting}` 时才可视为 live；`idle` / `error` / `offline` / 未知值必须按"Host 通话未能建立"处理，不得静默退化为"只有麦克风"。`callEpoch` 是应答时刻的通话代际（整数，每次全新开始通话递增）；`callId` 是该通话记录 id。客户端应保存 `callEpoch`（并可从后续 `state` 帧更新），在挂断时作为 `expectedEpoch` 发回。旧 Host 可能不返回这两个字段。

- 失败：
  - `401 unauthorized`：令牌无效/已吊销。
  - `403 forbidden-source`：源地址被拒。
  - `400 bad-request`：请求体不是 JSON 对象、`sessionId` 非法等。
  - `501 not-implemented`：旧 Host 未实现开始通话能力；客户端提示升级。
  - `502 call-start-failed`：Host 开始通话失败（例如缺少 MOSS API Key、连接 MOSS 失败）。`error.message` 已脱敏（`mlg_…` 掩码为 `mlg_***`）并截断到 300 字符；**不可重试**。
  - `503 service-unavailable`：网关正在关闭，可退避重试。
  - 旧网关没有该路由时返回 `404 not-found`；客户端必须给出"Host 需升级并重启插件"的明确错误，不得把 404/405/501 当作成功。

#### `POST /control/call.stop`

结束 Host 全局 MOSS 会话的显式操作。**产品语义：手机挂断 → PC 同步挂断；PC 挂断 → 手机同步挂断；任一端显式挂断都结束整通 Host 共享通话。**

- 远程客户端（Android）用户显式挂断（应用内"挂断"按钮、通知"挂断"动作）时：先 best-effort 发送 `POST /control/call.stop {"stopHost": true, "expectedEpoch": <当前 callEpoch>}`（Android 使用独立 IO scope，单次 `call.stop` 含重试共用一个 2.5 s 总预算、外层另有 3 s `withTimeoutOrNull` 兜底，不阻塞/不被本地清理取消；epoch 未知时可省略），**无论该请求成功、失败还是超时，都立即执行本地清理**（停止采集/播放、释放音频焦点、关闭 WebSocket、停止前台服务）。若请求未能确认 Host 已结束（含 `stopped:false`），客户端向用户显示可见提示："Host 通话可能仍在继续，请在桌面端挂断"。
- 致命错误、令牌失效、网络中断/重连、进程被杀或系统销毁服务**绝不**自动发送 `stopHost: true`；这些情况只做本地清理，避免一部手机的网络故障误杀共享通话。
- PC 挂断通过桌面 RPC `call.stop` 结束通话 → Host 变为 `idle` 并通过 `state` 帧广播；Android 在已观察到 live 状态（`connecting`/`attached`/`paused`/`reconnecting`）之后收到**终态** `state ∈ {idle, offline}` 才执行本地清理（不再调用 `call.stop`）。`error` 与 `reconnecting` 不被当作远端挂断。WebSocket 打开时握手快照里的初始 `idle`（`call.start` 之前）不是挂断。

- 请求体：`{}`、空 body，或 `{"stopHost": true, "expectedEpoch"?: number}`（仍须 `Content-Type: application/json`）。
- `stopHost` 缺省或为 `false`：**绝不请求 Host 结束通话**，Host 会话保持不变（仅为诊断/兼容路径，Android 不用它做"仅本机挂断"）。响应 `200 {"ok": true, "stopped": false, "state": <当前 CallState>}`。
- `stopHost === true`：携带可选 `expectedEpoch`（非负整数）时按该值请求 Host 结束通话。Host 只有在该 epoch 等于当前通话代际时才结束通话；**迟到的旧挂断不会杀掉新通话**——不匹配时立即返回 `200 {"ok": true, "stopped": false, "reason": "epoch-mismatch", "state": <当前 CallState>, "callEpoch": <当前代际>}`，通话保持原状。匹配时响应 `200 {"ok": true, "stopped": <result.stopped>, "state": <CallState>, "callEpoch"?: <number>}`（通常 `state: "idle"`；Host 已无通话时 `stopped: false`）。客户端把 `stopped:false, reason:"epoch-mismatch"` 视为**未确认结束**（不能声称已挂断 Host）。
- 失败：`400 bad-request`（非对象 body、`stopHost` 非布尔、`expectedEpoch` 不是非负整数）、`401`/`403` 同上、`501 not-implemented`（显式 `stopHost:true` 但 Host 未实现结束通话）、`502 call-stop-failed`（Host 结束通话失败，消息脱敏截断规则同上）、`503 service-unavailable`。
- **时序边界**：Host 正常收尾可能超过客户端 2.5 s 预算（`teardownConnection` 会等待在途 append 落定，再等待优雅关闭握手，默认 `closeTimeoutMs` 3000 ms）。因此手机可能在 Host 仍在正常收尾时就先到本地超时并显示"Host 通话可能仍在继续，请在桌面端挂断"，而 Host 稍后才完成 teardown 并广播 `state: idle`。这是**保守的超时提示，不代表 Host 挂断失败**：客户端必须继续处理随后到达的终态 `state`（`idle`/`offline`）并据此清理、消除提示；不得因本地超时而自动重发 `stopHost:true`。

### 3.4 语音配置字段补充

- 所有字符串比较区分大小写。
- 客户端提交的 `answers[].selected`/`custom` 按原样转发给 Host；Host 校验并 resolve DSH waterfall。
- 审批弹窗必须展示原始工具名与参数摘要，由用户明确点"批准一次"或"拒绝"；**任何回执、转写、MOSS 输出都不能代替用户作答或触发批准**。
- 多端同时在线时，先被 Host 接受的一方生效；其他端通过 `interactionResolved` 关闭弹窗，晚到的 `POST` 得到 409。
- `settings.get.profileLimits` 暴露三项语音输出参数的闭区间及服务端默认值：`speechRate {min:0.5,max:1.5,default:1}`（MOSS `speed`）、`volumeDb {min:-20,max:16,default:0}`（MOSS `volume_db`）、`deliveryLeadMs {min:300,max:10000,default:2000}`（MOSS `delivery_lead_ms`）。Host 读取旧设置时丢弃已废弃的 `profile.volume` 字段并按 `volumeDb:null` 处理。
- `VoiceProfile` 的 `speechRate` / `volumeDb` / `deliveryLeadMs` 均为 `number | null`：`null` = 跟随服务端默认，Host **不下发该字段**；只有显式数值才下发。`settings.set` 的 `profile` 为浅合并，显式 `null` 会覆盖旧数字。
- Host↔MOSS：每次 `configure()`（首连与每次 reattach/重连后的重配、退避重试）都在 `media.configured` 成功之后单独发送 `{action:"media.output.configure", speed?, volume_db?, delivery_lead_ms?}`，帧体只含非 null 字段，三项全为 `null` 时**不发任何帧**；`change_voice` 与之同级（其后发送）。成功回包 `media.output.configured` 的 `data` 为该会话**累计生效**的 `{volume_db, speed, delivery_lead_ms}`（只发一项也回显三项）。任何一项越界整包会被服务端以 `invalid_public_request` 拒绝，因此 Host 先按上面的区间本地校验（越界抛 `MossValidationError`，不发帧）。该步骤失败不影响通话：Host 写可恢复的 `lastError`，同一组值在本连接上不再重试。

---

## 4. WebSocket `/audio`

端点：`GET /audio`（HTTP/1.1 Upgrade: websocket）。其它路径拒绝 `404`。

### 4.1 握手与快照

- 认证方式见 §2.3。默认最大入站消息 `maxWsPayloadBytes = 256 KiB`（可由 Host 配置）；超过由 ws 层以 `1009` 关闭。
- 握手成功（`101`）后，服务器**立即**按顺序发送重连快照：
  1. 一帧 `state`：当前 Host 通话状态；
  2. 当前通话最近转写的**字幕补发**：网关保留的最近转写（最多 50 条，最旧在前；包含已完成定稿的行，以及仍在生成中的助手回复的**最新一版实时字幕**草稿）各一帧 `transcript`，与实时推送的 `transcript` 帧**完全同形、同 `at`**（可能为 0 帧）。Host 只推送助手终稿（草稿不 emit/不落盘/不补发），终稿的 `at` 是定稿时刻（见 §4.2 `transcript`）；若同一 run 的多个草稿版本到达网关，它们在补发缓冲里共享同一 `at` 并只占**一条**（内容为最新版本）。手机重连、首次连接一个已在进行的通话、或此前在线上的字幕被拥塞丢过时，均由此恢复字幕；
  3. 每个 pending 交互各一帧 `interaction`（按 Host 返回的顺序，可能为 0 帧）；
  4. 每个尚未清除的凭据录入提醒各一帧 `credential-request`（可能为 0 帧）。
- 快照发送完成之后才开始接收新的广播（WebSocket 保序，客户端看到的第一帧一定是 `state`）。
- 快照**不包含**：旧音频、`audioEnd`、`error`、通话历史；这些重连一律不重放。转写只补发**当前通话**最近 ≤50 条（仅网关内存，不落盘；Host `state` 进入 `connecting`（新通话开始）或 `idle`/`offline`/`error`（旧通话结束）时清空，内部 `callId` 变化时也整表清空，新通话不会继承上一通的字幕）。
- **客户端必须按 `(role, text, at)` 去重**补发的 `transcript`：客户端在传输断开期间保留的字幕会再次收到同样的帧，已持有的行忽略、不重复追加；同一 `text` 但新 `at` 是新的发言，照常追加。带 `turn` 的 `transcript` 按 `(role, turn)` 原地替换（见 §13.1）；`interaction` 同理按 `requestId` 去重。
- 所有帧都是 **UTF-8 文本帧**，每帧一个 JSON 对象（单行）。**不支持二进制帧**；收到二进制帧会回 `error: bad-frame` 且连接保持。

### 4.2 下行帧（Host → Client）

| `type` | 字段 | 触发/语义 |
| --- | --- | --- |
| `state` | `state: CallState`, `callEpoch?: number`, `callId?: string \| null`, `recoverable?: boolean`, `connectionId: number`, `muted: boolean`, `explicitMuted: boolean`, `globalMuted: boolean`, `uplink?: {selectedConnectionId: number \| null, mode: 'none' \| 'single' \| 'arbitrated'}` | 连接快照第一帧；之后每次通话状态变化广播。取值见 §3.3 `CallState` 表。真实 Host 附带 `callEpoch`/`callId`/`recoverable`：`recoverable:true` 表示可恢复的进行中状态（如重连后配置失败退避重试中的 `reconnecting`），**不是**终态；终态挂断只有 `idle`/`offline`。**每连接静音**：`state` 帧按**接收连接**分别构造——`connectionId` 是该 WS 连接的网关分配 id（单调递增，仅本连接生命周期内有效）；`muted` 是**该连接的有效上行静音**（`globalMuted \|\| explicitMuted`，权威值；客户端本地静音 UI 应以此为准）；`explicitMuted` 是该连接自己用 WS `mute` 帧设置的显式静音；`globalMuted` 是全局静音层。新连接/重连继承当前 `globalMuted`（因此 `muted` 可能为 `true` 而 `explicitMuted:false`）。`state` 帧**不含** `mutedConnections` 全量连接表；需要汇总请显式 `GET /state` 或看 Host 诊断。任一连接用 `mute` 帧改变自己的静音、连接打开/关闭、或全局层变化时，网关向每条连接重发以其自身状态定制的 `state` 帧（`state` 属于 `important`，高背压下不被软水位丢弃）。**上行来源可见性**：每条带 `connectionId` 的 `state` 帧还携带 `uplink: {selectedConnectionId: number\|null, mode: 'none'\|'single'\|'arbitrated'}`——**只含不透明连接 id 与该枚举**，绝不含 remote IP、auth kind、设备名或令牌；客户端以 `selectedConnectionId === connectionId` 判断"本机正在上行"，`selectedConnectionId` 非空且不等于本连接 id 时为"另一台设备正在上行"，为 `null` 时"当前无人上行"。`selectedConnectionId` 变化时网关立即向每条连接重发各自定制的 `state`。客户端角色映射：`mode === 'none'`（没有任何有效未静音连接）时显示"当前没有设备在上行"；`mode !== 'none'` 但 `selectedConnectionId === null` 是"连接已接受、首帧未到"的瞬间，必须单独显示"等待首帧音频"而不是"没有设备在上行"；没有 `uplink`（旧 Host 或字段被严格解析丢弃）或本端音频 socket 尚未连接/重连中（`connectionId` 未知）时统一显示"未连接/未上报"，不得臆测来源；非 live（idle 等）状态下面板不渲染该行。 |
| `transcript` | `role: string`, `text: string`, `at: number`, `turn?: string` | 一条转写字幕（`role` 通常为 `user` / `assistant`；`at` 为 Host 收到该转写帧的 epoch 毫秒；缺省时网关以自身时钟补齐）。**助手实时字幕**：`output.transcript.updated`（`{run_id,text,turn_id}`）按 run 取最新文本，`done` 定稿，被打断时用 `response.interrupted.text` 或最后草稿兜底；草稿不 emit/不落盘；`done`、`response.interrupted` 或挂断兜底在定稿时刻推送并落盘一次，终稿 `at` 取定稿时刻（不是首次草稿时间）。**用户转写**：`input.transcript.updated`/`done`/`revised` 的 `data.turn` 经 Host 归一化为字符串后作为可选字段 `turn: string` 下发（取值与折叠语义见 §13.1）；携带 `turn` 的帧表示"将该 `(role, turn)` 的字幕行替换为当前 `text`/`at`"；**没有 `turn` 的帧保持追加语义**。`revision`/`final`/`runId` 是 Host/网关内部元数据，**不上线**。该帧属于 `important` 优先级：不受控制帧软高水位丢弃。 |
| `audio` | `data: string`, `sampleRate: number`, `chunkId: string`, `runId: string`, `turnId: string`, `last: boolean`, `scopeEnd?: boolean`, `dropped?: number` | 一段待播放的下行 PCM16 音频。`data` 是标准 base64（带 `=` 填充）。`sampleRate` 是该帧的采样率 Hz（MOSS 下行可为 16000/24000/48000，客户端必须按每帧 `sampleRate` 播放，不可假设 16k 或恒定）。`chunkId` 在 run 的每个音频段内唯一（同 run 的后续段可能重新从 `1` 编号）；`runId` 标识一次助手音频回复；`turnId` 标识所属回合。**两段式信号**：① **`scopeEnd:true`**（总是伴随 `last:false`，仅在该字段为 true 时出现）挂在 MOSS `response.audio.done` 关闭的音频**段末/投递范围末**的那一块上（Host 收到 `audio.done` 即把持有的最后一块以 `last:false,scopeEnd:true` 刷出）。它表示"本段音频已全部投递"，**不是 run 终态**、不产生 `audioEnd`；客户端据此在全部收到的块真正播完后发送 `playedRun` → MOSS `playback.completed`（真实 MOSS 要收到该回执才发 `output.transcript.updated/done` 与 `response.ended`，否则约 15 s 后 `playback_timeout` → `interrupted{text:""}`，整轮无助手字幕）。同 run 后续音频（工具续答等）照常到达并重开播放。② **`last:true`** 只出现在整个 run 真正结束时的最后一个**承运块**上（由 Host 在真终态 `response.ended`/终态 `response.done`/`response.audio.stop`/`response.interrupted`/用户打断/挂断/teardown 时标出），网关紧跟其后发 `audioEnd`；若末块已在 `audio.done` 以 `scopeEnd:true` 刷出，则真终态改发独立的 `audioEnd`（见下行 `audioEnd`）。`scopeEnd:true` 帧上还可能带 `dropped?: number`（仅当网关为**本连接**丢弃过该 run 的音频块时出现，正整数）：客户端必须立即把该 run 标为 taint，之后即使本段块都播完也**不发 `playedRun`**（真终态的 `audioEnd.dropped` 可能更晚才到）。 |
| `audioEnd` | `runId: string`, `dropped?: number` | **整 run 真终态**标记：该 run 的音频已全部由服务器发出，不会再有正常续段。两种等价触发方式：① 紧跟在一个 `last:true` 的 `audio` 帧之后（承运块路径；即使该 `last` 帧因背压被丢弃，`audioEnd` 仍会送达）；② **独立发出**——末块已在 `response.audio.done` 以 `scopeEnd:true` 刷出时，Host 的真终态（`response.ended`/终态 `response.done`/`response.audio.stop`/`response.interrupted`/打断/挂断/teardown）由 Host 通知网关单独广播 `audioEnd{runId}`（排在该 run 已入队的音频之后）。`response.audio.done` 本身**不会**产生 `audioEnd`，每个 run 至多一次 `audioEnd`（重复终态被忽略）。`dropped`：仅当网关在本连接上确实丢弃过该 run 的音频块时出现，为正整数，表示丢弃块数；无丢块时省略（保持 `{type:"audioEnd",runId}`）。收到 `audioEnd` 后，若该 run 实际收到的块都已播完且未被 taint、未被用户打断/放弃，则发送一次 `playedRun`；`dropped>0` 的 run 不发送 `playedRun`（逐块 `played` 仍照发）。若本端已因 `scopeEnd:true` 且全部块播完而发过 `playedRun`，迟到的 `audioEnd` 不再重复发（每 `runId` 至多一次）。 |
| `interaction` | `req: InteractionRequest` | 新交互推送；或重连快照中每个 pending 交互一帧。同一 `requestId` 可能在快照与推送中各出现一次（极端竞态），客户端应按 `requestId` 去重（后到者覆盖/忽略均可）。 |
| `interactionResolved` | `requestId: string` | 该交互已解决（本端/其他手机/PC 先答），客户端立即关闭/禁用对应弹窗；之后本地不应再提交。正常每个 `requestId` 至多一次（网关对 Host resolved 回调与 HTTP answer 路径做了去重，内存有上限）。 |
| `credential-request` | `request: CredentialRequestNotice` | 后端模型经 `concertante_backend_request_credential` 请求 owner 录入某个用户凭据（或提醒内容有更新）：`{requestId, ref, reason, createdAt, lastRequestedAt, notifyCount, caller:{agentId?,sessionId?,callId?,rootCallId?}}`。网关按白名单清洗（`requestId`≤200、`ref`≤128、`reason`≤500、`caller` 各字段≤200），**绝不含凭据值**。新请求/更新时广播，重连快照回放仍 pending 的提醒。桌面浮层/设置页与 Android 客户端均渲染提醒卡片（ref + 清洗后 reason + 内联录入表单）；Android 的"忽略"仅本机本次通话内隐藏（网关无 HTTP dismiss 端点），保存成功或收到 `credentialRequestResolved` 后卡片消失。 |
| `credentialRequestResolved` | `requestId: string`, `ref: string` | 该凭据录入提醒已清除（owner 已保存该凭据、成功读取、开启后端可读、删除或忽略提醒，或提醒过期）：客户端关闭对应提醒卡片。 |
| `pong` | `t?: number` | 对 `ping` 的响应；若 `ping` 带有限数字 `t` 则原样回显。 |
| `error` | `code: string`, `message: string` | 协议级错误（见 §5）。除非是 `unauthorized`（随后关闭 `4401`），否则连接保持可用，客户端可继续发送。 |

下行 `audio` 块大小没有协议上限（Host/MOSS 可能给出任意大小的 PCM 块，通常几 KB 到几十 KB）。客户端按流式音频处理，不要假设每块固定时长。

### 4.3 上行帧（Client → Host）

#### `audio` — 实时麦克风 PCM

```json
{ "type": "audio", "seq": 0, "data": "base64(PCM16LE mono 16 kHz)" }
```

| 字段 | 规则 |
| --- | --- |
| `seq` | 必需，非负**安全整数**（`Number.isSafeInteger`）。每条连接内**严格递增**：第一帧可以是任意非负整数（建议从 `0` 开始），之后每帧必须 **大于** 本连接已接受的最后一帧 `seq`。 |
| `data` | 必需字符串。**canonical 标准 base64**：RFC 4648 标准字母表、带 `=` 填充、无空白、无 URL-safe 字符、尾部位为规范零；不得省略填充。解码后：非空、字节数为**偶数**（PCM16LE 采样）、**≤ 1024 字节**。 |

- 16 kHz 单声道 PCM16LE：每采样 2 字节；`640` 字节 = 320 采样 = 20 ms；`1024` 字节 = 512 采样 = 32 ms。推荐 640 或 1024 字节/帧。
- 每个被接受（通过校验、未被**有效静音**即 `globalMuted || explicitMuted`、且被选中/允许直通）的帧才会把解码后的原始 PCM 交给 Host 的上行入口；网关不重采样、不重排、不改音量。Host 的上行入口返回 `boolean | {accepted:boolean, reason?:string}`；网关按结果统计 `host.accepted/rejected(threw/rejectedByReason)/unknown`，**`forwardedToHost` 或 `host.accepted` 都不代表 MOSS 已收到**。
- **唯一未静音连接直通**：当前只有**一条**有效未静音连接时，网关无条件把它选为音源并转发其**全部**帧（包括数字静音/底噪帧——它们是 MOSS VAD 判断句尾所需），不做语音阈值门控。
- **多端音源仲裁（≥2 条有效未静音连接时）**：同一时刻只有**一路**连接的上行送 Host/MOSS。网关按近期语音活动、能量与稳定性在连接间选出音源；未选中的帧计入 `droppedByArbitration`，已选中的连接继续转发真实帧。源切换时网关保留并交接自句首起的真实音频预滚（不补零、不交错）。选源结果通过每条 `state` 帧的 `uplink` 字段与 `GET /state` 可观察。
- **严格递增、允许跳号**：若客户端本地丢了/没发某些帧，`seq` 可直接跳到更大的值（例如 `0, 1, 4, 5` 合法）。
- 违规处理：
  - `seq` 不是非负安全整数（负数、小数、字符串、`null` 等）→ `error code:"bad-frame"`，丢弃。
  - `seq` 小于或等于本连接已接受的最大 `seq`（重复/乱序回退）→ 丢弃并回 `error code:"audio-seq"`（`message` 含已接受的最大 seq）。
  - `data` 缺失/非字符串/非 canonical base64/解码为空/长度奇数/超过 1024 字节 → 丢弃并回 `error code:"audio-invalid"`。
  - **被拒绝的帧不推进 `seq` 水位**：只有通过全部校验且被接受的帧才更新最大 `seq`。因此坏 `data` 帧之后，客户端用同一个 `seq` 重发合法帧仍可被接受；下一个合法帧的 `seq` 必须大于最后**被接受**的 `seq`。
- `seq` 仅用于本连接内排序/防重复，不是可靠传输：不重传、不确认；重连后水位清零。
- **静音是每连接显式 + 全局层**：某连接发送 `mute(true)` 只设置该连接的**显式**静音（`explicitMuted:true`），上行被丢弃（计入 `droppedByMute`），不影响其它连接，也不改 Host 的全局标志/全局层。全局层（HTTP `/control/mute` 或 RPC `call.mute`）对**当前与未来所有连接**生效：新连接/重连继承 `globalMuted:true`（`state.muted:true, explicitMuted:false`）；全局解除只清除 `globalMuted`，**不会清除任何连接的显式静音**。有效上行静音 = `globalMuted || explicitMuted`。静音状态下客户端可暂停采集/发送；恢复后 `seq` 继续递增即可（无需连续）。每次重连都是新连接（`explicitMuted` 初始为 `false`），本地仍需静音的客户端应在 socket open 后重发 `muted:true`；若发送 `muted:false`，它只作用于该连接的显式位，**绝不会清除其它连接的静音或全局层**。
- **跳号可观测**：跳号仍合法并被接受，但网关统计 `gapsCount` / `missingFrames += seq - prevSeq - 1` / `maxGap` / `lastGapAt`（按连接 + 本通汇总）。跳号只证明这些帧**没有到达网关**，不能区分客户端从未发送与网络丢失，也**看不到**帧连续但内容为静音/零样本的"流内空洞"（后者需 Android 侧 overrun/补零诊断，见 §13.4）。
- 网关入站诊断（诊断快照的 `uplink` 部分）按连接统计 `received` / `accepted` / `forwardedToHost` / `droppedByMute` / `droppedByArbitration` / `bytes` 与拒绝分类 `rejected.{seqNonInt,seqNotIncreasing,badBase64,invalidLength,empty,oversized,tokenCheckError,closedOrDisposed}`；完整字段见 §13.3。

#### `played` — 单块真实播完回执

```json
{ "type": "played", "runId": "r-1", "turnId": "t-1", "chunkId": "c-17" }
```

- `runId`、`chunkId` 必填字符串，`chunkId` 非空；`turnId` **可选**（缺失、`""` 或非空字符串均可接受，取自对应下行 `audio` 帧；缺失/空串时 Host 从该 chunk 的音频上下文补全 `turn_id`）。只有 `turnId` 为非字符串或超长（>128 字符）才回 `error: bad-frame`。
- **只有该块 PCM 真正播放完成（AudioTrack 播放头越过该块末尾）后才发送**；收到/解码/入队/`write()` 返回都**不算**播完。
- 网关把它转成 Host 的可选播放回执事件 `{kind:'played',runId,turnId,chunkId}`（`turnId` 缺失/空串时以 `''` 透传，Host 组 MOSS 帧时省略空值）；不改变通话或交互状态，也不产生下行 ack。
- 重复/乱序的 receipt 原样转发，由 Host 决定如何使用；网关不做去重/持久化。

#### `playedRun` — 整个 run 播完回执

```json
{ "type": "playedRun", "runId": "r-1", "turnId": "t-1" }
```

- 发送条件（全部满足）：已收到该 run 的**"全部音频已投递"信号**——末块上的 `scopeEnd:true`（`response.audio.done` 段末的**非终态**信号）**或**真终态 `audioEnd`；该 run 实际收到的所有音频块都已真实播完（**包括**带 `scopeEnd:true` 的那一块；只有 `last:true` 或只有 `audioEnd` 而仍有块在播时都不得提前发）；该 run 没有被用户打断/放弃，也没有被 taint（`scopeEnd` 帧或 `audioEnd` 帧的 `dropped>0`，或客户端在播放就绪前的 pending 缓冲溢出时丢弃过该 run 的音频帧，或块解码/播放失败）。
- **每个 `runId` 至多发送一次 `playedRun`**。`scopeEnd:true` 使 run 在 `audioEnd` 到达**之前**就可能完成并发送 `playedRun`；随后迟到的 `audioEnd` 必须被已完成集合去重，不得再次发送。若服务端在 `audioEnd` 之后仍继续发送同一 `runId` 的音频（防御性支持），客户端应继续播放并照发逐块 `played`，但不得再次发送 `playedRun`。
- 若 `scopeEnd` 音频帧或 `audioEnd` 的 `dropped>0`（该 run 的音频被网关背压丢弃，可能是零块到达），该 run 被 taint：**不要**发送 `playedRun`；实际收到并播完的块仍逐块发送 `played`。`dropped` 可能先出现在 `scopeEnd:true` 的音频帧上（此时 `audioEnd` 可能尚未到达），客户端必须在该帧就 taint。
- 被打断/连接断开/放弃播放的 run **不要**发送 `playedRun`。
- `runId` 必填且非空；`turnId` 可选（推荐回显该 run 的 `turnId`，Host 会把它随 MOSS `playback.completed` 一并上报）。字段类型错误/`runId` 为空 → `error: bad-frame`。
- 网关转成 `{kind:'playedRun',runId,turnId?}`（`turnId` 仅在提供且非空时携带）。

#### `interrupt` — 用户打断（含已播毫秒）

```json
{ "type": "interrupt", "playedMs": 1240, "runId": "r-1", "turnId": "t-1" }
```

- 用户点停止/打断播放、或说话触发 barge-in 时发送。字段：
  - `playedMs`：可选，非负有限数字，默认 `0`。**被打断 run 实际已播放的毫秒数**（按已渲染的 PCM 采样数换算：`已播采样数 / sampleRate * 1000`，不含排队未播/被丢弃部分）。
  - `runId` / `turnId`：可选字符串，被中断 run 的标识（强烈建议带上）。
- 客户端发送前/同时应：停止并 `flush` 本地播放队列，丢弃该 run 所有未播块，并记住该 `runId` 为已放弃——之后迟到的同 `runId` 音频/`audioEnd` 一律忽略（新 run 正常播放）。正常播完的 run 不加入这个永久忽略集合。
- 网关处理顺序：先向 Host 上报播放中断事件 `{kind:'interrupted',playedMs,runId?,turnId?}`（若实现），再通知 Host 打断（Host 清空自己的播放队列、取消/打断当前输出并向 MOSS 上报播放停止）。
- 网关不会为 `interrupt` 回显 ack。Host 的打断/挂断/teardown 属于真终态：若 Host 还持有该 run 的最后一个音频块，会以 `last:true` 刷出并随后发出 `audioEnd{runId}`；客户端已把该 run 记为放弃，直接忽略即可。`playedMs` 非法（负数/非有限/非数字）、`runId`/`turnId` 非字符串 → `error: bad-frame` 且不通知 Host 打断。
- 只带 `{ "type": "interrupt" }` 也合法，此时向 Host 报告的 `playedMs` 为 `0`。若需要精确统计，务必计算并带上真实 `playedMs`。
- HTTP `POST /control/interrupt` 等价于打断但**不携带** `playedMs`（Host 不会收到 `interrupted` 回执事件）；远程客户端优先用本帧。
- 打断成功后，服务器可能继续收到上游在途的旧 run 音频帧并照常广播；客户端必须按上述规则丢弃旧 `runId` 的迟到帧，不能把它们当作新一轮播放。

#### `mute` — 静音开关

```json
{ "type": "mute", "muted": true }
```

- `muted` 必须为布尔；否则 `error: bad-frame`。
- **每连接显式静音**：只修改发送该帧的这条 WS 连接的 `explicitMuted`。不触碰 Host 的全局静音标志/全局层，不影响其它连接；因此手机静音不会同步静音电脑，反之亦然。`true`=该连接上行被网关丢弃（`droppedByMute`/`mutedFrames`）并非挂断；被静音连接立即退出音源仲裁。若全局层已静音，显式 `mute(false)` 仍只清显式位，有效 `muted` 保持 `true` 直到全局层解除。**重复/幂等的 `mute` 帧（值与当前显式位相同）不改任何状态，但仍会向发送连接回一帧定制的 `state`（仅回该连接，不广播、不影响其他连接或全局层）**，让重连重报/重复帧等竞态下客户端 pending 尽快收敛。
- 确认方式是 `state` 帧（`important`，不受控制帧软高水位丢弃）：网关向每条连接重发以其自身状态定制的 `{type:'state', state, connectionId, muted, explicitMuted, globalMuted, ...}`——`muted` 是有效值（`globalMuted || explicitMuted`）；发送者看自己 `muted`/`explicitMuted` 变为新值即生效；无新增 ack/event 名。`state` 帧**不包含** `mutedConnections`（全量连接表只在显式 `GET /state`/诊断中）。全局静音层只走 HTTP `POST /control/mute`（§3.3）或 RPC `call.mute`（作用于当前与未来连接，返回 `{muted, scope:'all'}`；不解除显式静音）。
- **静音期间的采集行为**：静音只关闭**上行闸门**，不停止采集。Android `AudioRecord` 读循环不查静音标志：仍在全速读取、重采样、切成 640 B/20 ms 帧，进入上行的入队环节后立即计入 `dropMuted` 并丢弃——不入队、不分配 `seq`、不 base64/JSON 编码、不 `ws.send`；静音期间队列不增长。解除静音只是谓词翻转，下一帧立即上行，无采集重建、无预热延迟、无开头丢帧。代价是静音期间仍占用麦克风（系统隐私指示与少量 CPU/电量）。手机/桌面诊断展示 `capture.mutedWhileCapturing*`（见 §13.4）与 `uplink.dropMuted`；桌面端 worklet 同理持续采集、在上行闸门丢弃。两端 UI 均显示"当前上行设备"和"本机已静音，但另一台设备仍在采集并上行"的提示。

#### `ping` — 应用层心跳

```json
{ "type": "ping", "t": 1730000000123 }
```

- 网关以 `{type:'pong', t?}` 回应。Android 每 10 s 发送一次（静音期间也发送），并同时启用 OkHttp 协议层 ping（10 s）；桌面音频客户端同样每 10 s 发送一次应用层 `ping`。
- **服务端 token 连接存活超时**：`token` 认证的 `/audio` WS 若连续 `tokenIdleTimeoutMs`（默认 45 s）没有收到任何入站帧（audio / ping / mute / 回执 / client-diagnostics），网关以应用自定义关闭码 **4002**（`idle timeout`）软关闭，宽限后 `terminate`，并在 `uplink.connections[].closeReason = 'idle-timeout'` 记录；回环 `ticket` 连接不适用该超时。
- **重连重叠 / 同令牌旧连接**：手机断网重连时新 socket 可能先认证、旧 socket 仍在网关侧半开。若存在**同 tokenHash 且同 remote 地址**、`connId` 更小的旧连接，网关在接入新连接时、新连接每个入站帧到达时以及每 `tokenLivenessSweepMs`（默认 2 s）的巡检中判断它是否已死，满足任一条件就标记为 `superseded`：① 已静默 ≥ `tokenSupersedeIdleMs`（默认 5000 ms，大于静音时仍每 2 s 发送的 `client-diagnostics` 心跳周期，另加每 10 s 应用层 ping 的余量）——仍在发心跳的静音旧连接永远不会达到该阈值；② 未到静默阈值时用 **WebSocket 协议层 ping/pong 探测**其 TCP 通路（`tokenLivenessProbeTimeoutMs`，默认 600 ms）：任何仍存活的客户端都会自动回 pong，因此不会被回收；半开/已断的旧连接不会回 pong，超时即判定为死。被回收的旧连接立即移出连接表与仲裁/上行（不再转发、不再计入 `unmutedConnections`），刷新仲裁让新连接立刻成为唯一源，然后发送正常 close 帧（自定义关闭码 **4001**，`superseded by a newer connection`），2 s 宽限后才 `terminate`；`uplink.connections[].closeReason = 'superseded'`。仍在发送音频或仅发送 ping/`client-diagnostics` 心跳的旧连接都不会被回收（同一令牌被多台设备共用时不会互相踢），只有真正半开/已死的旧连接才会让位。token 分发模型建议一机一令牌（配对兑换为每台设备铸独立设备令牌）。
- `t` 可选，有限数字（常见为毫秒时间戳）；非数字/NaN/Infinity → `error: bad-frame`。服务器回 `{"type":"pong","t":...}`（原样回显 `t`，未带则不回显）。
- 建议每 15–30 秒发一次；`pong` 超时（例如 5–10 秒）可视为连接死亡并重连。WebSocket 协议层 ping/pong 由 `ws` 自动处理（OkHttp 的 `pingInterval` 可用）；应用层 `ping` 用于端到端 RTT/存活判断。Android 的具体取值见 §10.5。

### 4.4 `seq` 规则小结（示例）

| 事件 | 已接受最大 seq | 结果 |
| --- | --- | --- |
| 收到 `seq=0`, 合法 data | `null → 0` | 接受，转发 |
| 收到 `seq=2`, 合法 data | `0 → 2` | 接受（允许跳号），转发 |
| 收到 `seq=1`, 合法 data | 2 | 丢弃，`error audio-seq` |
| 收到 `seq=2`, 合法 data | 2 | 丢弃（重复），`error audio-seq` |
| 收到 `seq=4`, 坏 base64 | 2 | 丢弃，`error audio-invalid`；水位仍为 2 |
| 收到 `seq=4`, 合法 data | `2 → 4` | 接受，转发 |
| 收到 `seq=3`, 合法 data | 4 | 丢弃，`error audio-seq` |

---

## 5. 错误码表

### 5.1 WebSocket 下行 `error.code`

| code | 含义 | 连接 |
| --- | --- | --- |
| `bad-json` | 文本帧无法解析为 JSON。 | 保持 |
| `bad-frame` | JSON 不是对象、缺少字符串 `type`、未知 `type`、字段类型/取值非法、二进制帧、过大音频字段格式等。 | 保持 |
| `audio-seq` | `audio.seq` 不大于已接受的最大 seq（重复/乱序回退），该帧已丢弃。 | 保持 |
| `audio-invalid` | `audio.data` 不是 canonical base64，或解码后为空/奇数长度/>1024 字节，该帧已丢弃且不推进 seq。 | 保持 |
| `unauthorized` | 已建立连接后令牌被吊销/失效；随后关闭 `4401`。 | 即将关闭 |
| `internal` | Host 调用抛错或网关处理入站消息/发送失败（例如提交上行音频或打断时抛错）。 | 保持 |

### 5.2 WebSocket 关闭码

| 关闭码 | 方向 | 含义 / 客户端动作 |
| --- | --- | --- |
| `4401` | 服务器 | 令牌吊销/失效（reason `unauthorized`）。不可自动重试；刷新令牌或提示重新配对。 |
| `4001` | 服务器 | 同令牌旧连接被更新的连接取代（reason `superseded by a newer connection`）。可按退避重连（当前连接通常已由新连接替代）。 |
| `4002` | 服务器 | token 认证连接空闲超时（reason `idle timeout`）。检查心跳并重连。 |
| `1001` | 服务器 | 网关正在关闭/重启（reason `gateway shutting down`）。可按退避重连。 |
| `1000` | 双方 | 正常关闭。客户端主动关闭后不自动重连。 |
| `1009` | 服务器（ws 层） | 入站消息超过 `maxWsPayloadBytes`（默认 256 KiB）或帧过大。客户端修正负载后重连。 |
| `1013` | 服务器 | 慢消费者：连接待发缓冲超过硬上限（`maxOutboundBytesPerConnection`，默认 16 MiB）。客户端重连后由快照恢复字幕。 |
| `1006` | 客户端观察到 | 连接异常中断（无 close 帧）：网络切换、Tailscale 断开、进程被杀等。按退避重连。 |

### 5.3 HTTP `error.code`

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `bad-request` | 请求路径非法、body 非 JSON 对象、控制字段形状错、读取/解析失败、凭据 `allowBackendModelRead` 非布尔等。 |
| 400 | `invalid-json` | body 不是合法 JSON。 |
| 400 | `invalid-answer` | `InteractionAnswer` 形状不合法（kind/outcome/answers 字段）。 |
| 400 | `invalid-ref` | 凭据 ref 不匹配 `^[A-Za-z_][A-Za-z0-9_]*$` 或超长。 |
| 400 | `invalid-value` | 凭据 value 为空/纯空白/非字符串/超过 8192 字符。 |
| 400 | 宿主自定义 code | `POST /credentials` 时 Host 抛出的带合法 `code` 的错误（如 `save-failed`、`moss-key-not-allowed`、`invalid-ref` 等）；message 已脱敏。 |
| 401 | `unauthorized` | 常规端点（及 WS 握手）缺失/无效/已吊销/已过期令牌，或出示了配对令牌（配对令牌只用于 `/pairing/redeem`）；带 `WWW-Authenticate: Bearer`。 |
| 401 | `invalid-token` | 仅 `POST /pairing/redeem`：缺失配对令牌、未知/过期/已吊销的配对令牌、或拿设备令牌来兑换；带 `WWW-Authenticate: Bearer`，计入每源失败限流。 |
| 403 | `forbidden-source` | 源地址不在白名单。 |
| 403 | `forbidden-origin` | 配置了 Origin 白名单且请求的 `Origin` 不在其中。 |
| 403 | `ticket-loopback-only` | 非回环对端在 WS 握手时出示了回环 audio ticket。 |
| 404 | `not-found` | 未知端点。 |
| 405 | `method-not-allowed` | 方法不允许；带 `Allow` 头。 |
| 409 | `interaction-not-pending` | 交互不存在、已解决、或答案不被 Host 接受；不会生效。 |
| 410 | `already-consumed` | 仅 `POST /pairing/redeem`：该配对令牌已兑换过（重放）；不会铸新设备令牌，不影响已发出的设备令牌。 |
| 413 | `payload-too-large` | body 超过 64 KiB（凭据）或 1 MiB（其它）；连接关闭。 |
| 415 | `unsupported-media-type` | POST 的 Content-Type 不是 `application/json`（`POST /pairing/redeem` 仅在对端带了 body 或显式 Content-Type 时检查；无 body 且无 Content-Type 可用）。 |
| 429 | `too-many-requests` | 同一源地址认证失败次数超预算（默认 30 次/10 s 窗口，冷却 10 s）；带 `Retry-After`（秒）。对 `/pairing/redeem` 同样生效，且冷却期内有效配对令牌也先被 429 拒绝、不被消费。 |
| 500 | `internal` | 网关内部错误或 Host 调用抛错（读取通话状态、待处理交互、交互应答、静音、打断等）。 |
| 500 | `credential-save-failed` | 凭据保存失败且 Host 未给出合法错误 code；通用消息，不含内部细节。 |
| 501 | `not-implemented` | 旧 Host 未实现对应的可选能力（如开始通话、显式结束通话）。 |
| 502 | `call-start-failed` / `call-stop-failed` | Host 开始或结束通话失败；`error.message` 已脱敏并截断到 300 字符。 |
| 503 | `service-unavailable` | 网关正在关闭，或端点暂不可用。 |

HTTP 成功响应也可能带 `ok: true/...` 或纯数据包络（`/state`、`/interactions` 没有 `ok` 字段），见 §3.1。

---

## 6. 背压与丢帧（服务器行为）

实时音频优先保证低延迟，不保证完整送达：

- 每个连接维护一个待发音频队列。仅当 `ws.bufferedAmount <= audioBackpressureBytes`（默认 **4 MiB** = 4×1024×1024）时才把帧交给 `ws.send`。
- 队列有界（默认值，可由 Host 构造参数调整）：**`maxQueuedAudioChunks` = 64** 个未发 `audio` 块、**`maxQueuedAudioEndFrames` = 32** 个未发 `audioEnd`、总字节数 **`maxQueuedAudioBytes` = 512 KiB**。超限时**丢弃最旧的未发 `audio` 块**并增加计数，新到的块继续入队（保留最新音频）；`audioEnd` 只有在没有可丢弃的音频块时才被丢弃（同一 run 的重复 `audioEnd` 入队时合并）；`audioEnd` 与 `state`/`transcript`/`interaction` 等控制帧**不走**这个音频队列，不会被此机制丢弃。
- 因此客户端可能观察到 `chunkId` 不连续/缺块。**不要等待缺失块**：按收到的帧顺序依次播放；`played` 只对实际收到并播完的块发送。
- **`dropped`**：若某个连接的队列为该 run 丢弃过至少一个音频块（含 `last:true` 的块 / `scopeEnd:true` 的末块），该连接的 `audioEnd` 帧会带 `dropped: <正整数>`（按连接分别计数，无丢块时不带该字段）。该连接收到的、带 `scopeEnd:true` 的音频帧在发送时也会附上当时已累计的 `dropped`（按连接、按 run；同样只在 >0 时出现，且不消耗计数，之后 `audioEnd` 仍会带同一计数）。因为 `scopeEnd:true` 会让客户端在 `audioEnd` 到达之前就发 `playedRun`，客户端必须在 `scopeEnd` 帧上读取 `dropped>0` 并立即 taint 该 run，否则会为被背压截断的音频发出虚假的整 run 回执。这表示该 run 的音频不完整：客户端对它**不发 `playedRun`**，只对实际收到并播完的块发逐块 `played`。注意 `audioEnd` 自身在极端拥塞、无音频可丢时也可能被丢弃（计入 `droppedAudioEndFrames`）；此时客户端不会收到该 run 的 `audioEnd`，自然也不会发 `playedRun`。
- 丢帧对客户端是静默的（不发送逐帧 `error`），避免拥塞时雪上加霜。Host/诊断侧可读网关统计：`{ connections, tokenConnections, ticketConnections, droppedAudioChunks, sentAudioChunks, droppedAudioEndFrames, droppedControlFrames, closedSlowConsumers, listeners, uplink }`（累计值；`sentAudioChunks` 在 `ws.send` 写完成回调成功后计数；`uplink` 见 §13.3）。
- **控制帧的背压规则**：当连接 `ws.bufferedAmount` 超过控制帧软高水位 `controlBackpressureBytes`（默认 **1 MiB**）时，`state` 广播等 `important` 帧（`state`、`transcript`、`interaction`、`interactionResolved`、`credential-request`、`credentialRequestResolved`）**不会被丢弃**；`error` 帧属于可丢弃（拥塞时不发送，并计入 `droppedControlFrames`）；`pong` 合并到最新 `t`，待缓冲下降后发送。硬上限（默认 16 MiB/连接）对包括 `important` 在内的所有帧生效：超限以 `1013` 关闭慢消费者（计入 `closedSlowConsumers`），客户端重连后由快照补发最近转写。上行侧（Host→MOSS）的连接层背压与这里的下行队列丢帧是不同计数（见 §13.3）。
- 背压阈值与队列上限可由 Host 构造参数调整（`audioBackpressureBytes`、`maxQueuedAudioChunks`、`maxQueuedAudioEndFrames`、`maxQueuedAudioBytes`、`controlBackpressureBytes`、`maxOutboundBytesPerConnection`）；协议不暴露给客户端。

---

## 7. 重连行为

### 7.1 客户端动作

1. 断开/检测到 `1006`、收到 `1001`/`1013`/`4001`/`4002` 后，以退避重连**同一枚设备令牌**（扫码兑换得到的 `kind:'device'` 令牌，不是二维码里的配对令牌）：例如 0.5 s、1 s、2 s、4 s、8 s，上限 15–30 s，加随机抖动；网络恢复（ConnectivityManager / Tailscale 路由可用）可立即重试一次。
2. 每次重连都是全新连接：
   - `seq` 水位清零（建议从 0 重新开始）；
   - 清空本地播放队列和半播音频（停止 AudioTrack/`flush`）；**不**期待旧音频/`audioEnd`/`error` 被重放；**字幕例外**：快照会在 `state` 之后补发当前通话最近 ≤50 条转写（同形 `transcript` 帧，含进行中助手回复的最新一版实时字幕草稿）。客户端可保留已显示的字幕并按 `(role,text,at)` 去重合并，也可清空后仅用补发重建；
   - 清空本地 pending 交互集合（随后由快照重建）。
3. 连接成功（`onOpen`）后等待快照：第一帧 `state` 替换本地通话状态；随后是最近转写的 `transcript` 补发帧（去重合并进字幕列表），再随后每个 `interaction` 帧加入 pending 集合，以及 `credential-request` 帧重建提醒。之后到达的推送正常处理。快照与推送之间不会交错。
4. 断线时未完成的 run：不要发送 `playedRun`；已真实播完的块的 `played` 回执在断线时无法送达，属正常丢失（回执是 best-effort）。
5. `401`/`4401`（设备令牌无效/被吊销）：停止自动重试，提示用户重新扫码配对以取得新的设备令牌（替换 Keystore 中的旧值）；`403` 检查 Tailscale ACL 与源白名单。`POST /pairing/redeem` 的 `401 invalid-token` / `410 already-consumed` 同样不自动重试，提示重新扫码；`429` 按 `Retry-After` 退避。
6. 重连后 Host/MOSS 会话仍由 Host 管理并继续；客户端只是重新附着到这个实时通道。
7. 已加入的共享通话被另一端挂断：Host 变为 `idle` 并向所有连接广播 `{"type":"state","state":"idle",...}`。客户端在观察到过 live `state` 且本机通话已激活后收到**终态** `state ∈ {idle, offline}` 才应停止采集/播放/焦点并关闭本地会话；这是"PC 挂断 → 手机同步挂断"的路径，**不**再发送 `call.stop`。`error`（致命错误）与 `reconnecting`（含 `recoverable:true` 的重连后配置退避失败）**不是**挂断信号，不得据此清理本地通话。`call.start` 之前快照里的 `idle` 不得当作挂断。

### 7.2 服务端对重连的处理

- 新 WS 以同一**设备令牌**认证通过即可建立，无需再次扫码；服务器立刻发 `state` + 最近转写（最多 50 条）+ pending `interaction` 快照 + pending 凭据提醒。配对令牌不能用于升级 WS，必须先兑换；设备令牌被吊销后同一令牌重连会 `401`，手机必须重新扫码兑换新的设备令牌。
- 服务器**不会**为旧连接缓存/重放音频或错误。唯一被重放的控制帧是**当前通话的转写**：网关在收到 Host 的转写行时把最近 50 条存入自身内存环形缓冲（与实时广播同形同 `at`、`important` 优先级），新连接快照时逐条重放。**带 `turn` 的用户行**按 `(role:'user', turn)` 在环形缓冲里原地替换（`updated` 草稿 → `done` 定稿 → `revised` 修订都只占一条）；**实时助手草稿**与同一 run 的后续草稿/定稿保持原来的原地替换；没有 `turn` 的旧式用户行仍为追加语义。Host 状态进入 `connecting`（新通话）或 `idle`/`offline`/`error`（旧通话结束）时立即清空缓冲；内部 `callId` 变化的字幕行也会先整表清空再写入。仅内存、不落盘、不跨通话继承。
- 旧连接若仍然半开，绑定的令牌被吊销时会被吊销事件立即以 `4401` 关闭；在此之前它发来的 `played` 等入站回执仍先经过每帧 epoch 比较/复查，令牌仍有效才按原连接处理。客户端应确保旧 socket 已 `cancel()`/关闭。

### 7.3 多客户端

- 允许多个已认证客户端同时连接（例如手机 + 桌面备用入口）。
- 下行 `audio`、`audioEnd`、`state`、`transcript`、`interaction`、`interactionResolved`、`credential-request`、`credentialRequestResolved` **广播给所有连接**；每个连接独立做背压与丢帧（慢的客户端只影响自己的队列）。
- `interrupt`、应答交互、提交凭据的效果是全局的（作用于同一个 Host 通话）；**WS `mute` 是每连接显式静音**（§4.3），只影响发送 `mute` 帧的那条连接；HTTP `/control/mute` 与 RPC `call.mute` 设置的是**全局静音层**（作用于当前及未来连接，绝不清除每连接显式静音）。
- **上行音源选择/仲裁**：只有一条有效未静音连接时网关无条件直通它的全部帧（含静音，供 MOSS VAD 使用）；≥2 条有效未静音连接时才仲裁，同一时刻只有一路转发给 Host/MOSS。仲裁会排除持续稳态/平稳噪声作为新音源，并在确认语音证据后切换源（保留句首预滚）。网关在每条 `state` 帧的 `uplink` 中告知当前选中源与模式（`none`/`single`/`arbitrated`），并通过 `GET /state` 与诊断暴露 `mutedConnections`。未选中帧计入各自 `notSelectedFrames`/`droppedByArbitration`。
- 交互由**最先被 Host 接受**的应答生效；其他客户端收到 `interactionResolved`，再提交得到 `409`。
- 各客户端的 `played`/`playedRun`/`interrupted` 回执都会转发给 Host 的可选播放回执处理；Host 可自行决定如何合并（例如取最慢/最先者）。

---

## 8. 播放回执语义（重点）

1. **真实播完才 `played`**。Android 的 `AudioTrack` 写入成功只表示数据进入播放缓冲；必须跟踪播放头（`getPlaybackHeadPosition()`/`getTimestamp()`），当某块最后一个采样真正被渲染后才发送该块的 `played`（`runId`/`turnId`/`chunkId` 原样回显）。
2. **全部投递且全部播完才 `playedRun`，且每个 runId 至多一次**：完成条件为 `（末块 scopeEnd:true 或收到真终态 audioEnd）且该 run 实际收到的所有块都已完成真实播放`，并且未被用户打断/放弃、未被 taint（`scopeEnd`/`audioEnd` 的 `dropped>0` 或本地 pending 溢出丢帧）。`scopeEnd:true` 是 `response.audio.done` 关闭音频范围时的**非终态**信号：它让客户端无需等 `audioEnd` 就能发 `playedRun` → MOSS `playback.completed`，而真实 MOSS 必须收到该回执才会发出助手字幕与 `response.ended`（否则约 15 s `playback_timeout` → `interrupted{text:""}`）。若因 `scopeEnd` 已发过 `playedRun`，迟到的 `audioEnd` 不得再触发第二次。`audioEnd`/`scopeEnd` 早于最后一块播完到达是正常的（网络先行、播放滞后），此时应等待队列播空再发。`scopeEnd` 块本身是 `last:false` 且不产生 `audioEnd`；同 run 的后续段继续播放。若 `audioEnd` 之后又收到同 run 的新音频，可重开播放但不再发第二次 `playedRun`。仅收到 `last:true` 或仅收到 `audioEnd` 而仍有块在播时都不提前发。
3. **`interrupt` 清队列并报已播毫秒**：用户打断时，先停止播放并清除本地未播队列，计算该 run 已经真正播放的毫秒数 `playedMs`，带上 `runId`/`turnId` 发送 `interrupt`。此后忽略该 run 的迟到音频/`audioEnd`。服务器先向 Host 上报 `interrupted`（含 playedMs/runId/turnId），再通知 Host 打断，取消 Host/MOSS 侧输出。
4. **回执不参与授权**：`played`/`playedRun`/`interrupt` 只是播放生命周期信息；永远不会批准审批、回答问题或改变凭据状态。
5. **回执是 best-effort**：不持久化、不重发、无 ack；断线丢失由 Host 容错（Host 也可完全不处理播放回执，此时回执被忽略）。重复回执原样转发。**Host 兜底**：`response.audio.done` 刷出最后一块后，若宽限期（默认 5 s；MOSS 的 `playback_timeout` 约 15 s）内没有任何客户端发来该 run 的 `playedRun`（旧客户端、监听播放停滞、断线等），Host 会代发一次 MOSS `playback.completed{run_id,turn_id}`，以免整轮助手字幕丢失；与真实回执去重：真实 `playedRun` 先到则取消定时器，Host 已代发后迟到的真实 `playedRun` 不再转发第二次；被打断/终态结束的 run 不再代发。到期时若 MOSS 传输暂不可用（发送返回 `false`/抛错），Host 会在同一通话代际内再排一个宽限期重试，直到成功或通话结束。
6. **被背压丢弃的块不会产生 `played`**（客户端从未收到）。若网关为该 run 丢过块，`scopeEnd:true` 音频帧与 `audioEnd` 都会带 `dropped>0`（前者在发送时按当时已累计数附上，不消耗计数），该 run 被 taint：**不发 `playedRun`**（逐块 `played` 仍照发）。没有任何丢块且实际收到的块都播完时才发 `playedRun`。
7. **`audioEnd` 只表示真终态；`scopeEnd` 表示段末全部投递（非终态）**：`audioEnd` 由 `response.ended`/非工具中继的 `response.done`/`response.audio.stop`/`response.interrupted`/用户打断/挂断/teardown 触发；如果真终态到达时末块已被 `audio.done` 以 `scopeEnd:true` 刷出，则 `audioEnd` 独立发出（无需 `last:true` 承运块）。`response.audio.done` 只关闭当前音频范围：段末块 `last:false, scopeEnd:true` 且不产生 `audioEnd`。工具调用轮（`response.done` 含 `function_call`）共享同一 `run_id` 的续答也不是终态。
8. **兜底回执的残余风险**：第 5 条的宽限期从 Host 刷出 `scopeEnd` 起按**墙钟**计时（默认 5 s），不反映客户端 `AudioTrack` 的实际播放进度。若客户端收到 `audio.done` 时队列里仍有 **>5 s 未播音频**（例如音频焦点暂停/延迟获得焦点后长时间停顿、很长的回复仍在排队、蓝牙连接或起播延迟、切后台/设备卡顿使播放头停滞），Host 会在客户端真正播完之前代发 `playback.completed`；此后该 run 真正播完时客户端发出的 `playedRun` 会因已代发而被抑制（不再转发第二次），逐块 `played` 与已入队音频的本地播放不受影响。后果是 MOSS 可能更早结束该 run：助手字幕/后续轮次时序可能提前，而本地播放仍在继续。该风险只针对"已收到 `scopeEnd`、真实 `playedRun` 尚未发出但播放进度严重滞后"的慢客户端；旧客户端、taint、播放停滞本来就要靠兜底拿回字幕。

---

## 9. 典型时序示例

配对 + 兑换（一次性，扫码后立即执行；此后只用设备令牌）：

```text
桌面设置页                     Gateway (Host)                     Android
   │ pairing.qrcode (owner RPC)     │                                │
   │───────────────────────────────>│ 铸 kind:'pairing' (TTL 15min)  │
   │<── payload{token,label,host} ──│ record.id + redeemHint         │
   │ 显示二维码（弹窗关闭/60s 按配对 record.id 调 tokens.revoke）      │
   │                                │<── 扫码，取 payload.token ─────│
   │                                │<── POST /pairing/redeem ───────│
   │                                │    Authorization: Bearer 配对令牌
   │                                │    body 可省略/{}/{"label"?}    │
   │                                │ 原子：配对记录 consumedAt+revokedAt
   │                                │       新设备记录 新id 同label 无expiresAt
   │                                │──── 200 {ok,token:设备令牌,record{kind:'device'},expiresAt:null} ─>│
   │                                │<── WS /audio + 后续 HTTP：Bearer 设备令牌
```

通话/交互时序：

```text
Android                                   Gateway                         Host
   │  WS GET /audio  Authorization: Bearer <设备令牌> │                     │
   │───────────────────────────────────────>│ token check + allowlist      │
   │  101 Switching Protocols (moss-concertante.v1)│                       │
   │<───────────────────────────────────────│ state / pending interactions │
   │<──── {"type":"state","state":"attached"}                                │
   │                                        │                              │
   │──── {"type":"audio","seq":0,"data":...}│ validate seq/base64/≤1024B   │
   │                                        │──── uplink PCM16(data) ─────>│
   │                                        │<──── audio out (chunk) ──────│
   │<──── {"type":"audio",...last:false} ───│  c-1（普通块）               │
   │──── response.audio.done（MOSS→Host）    │  Host 立刻把持有末块刷出：   │
   │<──── {"type":"audio",...last:false,     │  scopeEnd:true（非终态，     │
   │        "scopeEnd":true[,"dropped":n]} ──│  不发 audioEnd）             │
   │  (AudioTrack 真正播完每块)              │                              │
   │──── {"type":"played",...,"chunkId":"c-1"} ────────────────────────────>│ playback receipt(played)
   │──── {"type":"playedRun","runId":"r-1"} ───────────────────────────────>│ playback receipt(playedRun)
   │                                        │──── playback.completed ─────>│ MOSS 收到回执后才发
   │<──── output.transcript.updated/done + response.ended (MOSS→Host)       │ 助手字幕与 response.ended
   │<──── {"type":"audioEnd","runId":"r-1"} ─│  真终态：独立 audioEnd（可选 "dropped":n；若末块未刷出则改为 last:true 承运块紧跟 audioEnd）
   │                                        │<──── interaction event(req) ─│
   │<──── {"type":"interaction","req":...} ─│                              │
   │──── POST /interactions/{id}/answer ───>│── answer interaction ───────>│
   │<──── 200 {"ok":true,"requestId":...,"accepted":true}                    │
   │<──── {"type":"interactionResolved","requestId":...} (广播，去重一次)   │
```

---

## 10. Android 原生客户端实现要点

（原生 Kotlin，`minSdk 26`、`targetSdk 35`；WebView 仅可作登录 POC，不是交付路线。当前实现说明另见 [`android/README.md`](../android/README.md)。）

### 10.1 权限与前台服务

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<service
    android:name=".service.CallService"
    android:exported="false"
    android:foregroundServiceType="microphone|mediaPlayback" />
```

- 以上为与协议相关的最小权限/服务声明；完整清单（网络状态、音频设置、蓝牙、相机、WakeLock 等）与各版本行为见 [`android/README.md`](../android/README.md)。
- `RECORD_AUDIO`、`POST_NOTIFICATIONS`（Android 13+）是运行时权限，需在用户点击"开始通话"的可见 Activity 中请求；被拒绝时不得启动采集。
- 使用**前台服务**承载采集/播放/WebSocket 以在后台/息屏时继续；`foregroundServiceType="microphone|mediaPlayback"`（麦克风采集 + 回复音频播放）。Android 14+ 必须持有 `FOREGROUND_SERVICE_MICROPHONE` 与 `FOREGROUND_SERVICE_MEDIA_PLAYBACK` 并在启动后及时调用 `startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)`；Android 8–13 使用 `startForeground(id, notification)` 兼容重载。
- Android 12+ 限制从后台启动 FGS；Android 14+ 对 `microphone` 类型要求服务从可见 Activity/合规场景启动。必须由用户在通话界面主动点开始。
- OEM 省电策略可能杀后台：引导用户关闭电池优化并加入厂商白名单；用常驻通知显示通话/静音状态与"挂断"入口。
- 注意 `AudioManager` 音频焦点/路由（听筒/扬声器/蓝牙），`WifiLock`/`PARTIAL_WAKE_LOCK` 仅在通话期间持有并及时释放。

### 10.2 采集：AudioRecord（16 kHz 单声道 PCM16LE）

- 目标格式：`AudioFormat.ENCODING_PCM_16BIT`、`CHANNEL_IN_MONO`、采样率 **16000 Hz**，小端 PCM16。
- 音源按路由选择：内置/系统默认麦、蓝牙 SCO 优先 `VOICE_COMMUNICATION`；有线/USB 耳机优先 `VOICE_RECOGNITION`（以利于 ASR）。不同设备可用源不同，需有回退。
- `AudioRecord.getMinBufferSize(16000, CHANNEL_IN_MONO, ENCODING_PCM_16BIT)` 若返回 `ERROR_BAD_VALUE`/`ERROR`，说明该设备不支持 16k 直采：改用设备支持的采样率（如 48000）采集并**自行重采样到 16 kHz 单声道 PCM16LE**；也可检查初始化后的 `audioRecord.sampleRate` 是否确为 16000。`getMinBufferSize` 只是下限，不是低延迟保证。
- 读取循环：每次读偶数个字节；把读到的小块累积拼成固定上行帧（推荐 **640 字节 = 20 ms**，或 **1024 字节 = 32 ms**），每帧分配递增 `seq`，`Base64.encodeToString(frame, Base64.NO_WRAP)` —— **必须带标准 `=` 填充**（不要 `NO_PADDING`；不要 `URL_SAFE`），然后经 JSON 发送。每帧解码后 ≤1024 字节且为偶数。
- 采集线程与 WS 回调线程解耦，不要让 `onMessage` 阻塞采集。静音只关上行闸门：采集可继续并在入队前丢弃（见 §4.3 `mute`）。
- 可用 `AcousticEchoCanceler.isAvailable()` + `create(audioRecord.audioSessionId)` 开启回声消除（并非所有设备支持）；蓝牙/免提切换时重新评估路由。

### 10.3 播放：AudioTrack（按每帧 `sampleRate`）

- 按 `audio` 帧的 `sampleRate`（16000/24000/48000 Hz…）创建/重建 `AudioTrack`：`AudioFormat` 为 `ENCODING_PCM_16BIT`、`CHANNEL_OUT_MONO`、对应采样率、`MODE_STREAM`，缓冲用 `AudioTrack.getMinBufferSize(...)` 的合理倍率。
- **按路由选择 `AudioAttributes` usage**：耳机类路由（蓝牙 SCO、有线、USB 耳机）默认用 `USAGE_MEDIA`（媒体音量，`STREAM_MUSIC` 控制）；机身扬声器/听筒用 `USAGE_VOICE_COMMUNICATION`（平台 AEC 需要本机 TTS 作为通话 far-end 回声参考）。`CONTENT_TYPE_SPEECH`。usage 不能热改：路由变化时当前轨先把已写入的块全部播完并正常产生 `played`/`playedRun`，再以新 usage 重建下一条轨，队列中的后续块在新轨继续，不丢帧、不改回执语义。
- **应用侧增益**：`playbackTrackGainPermille`（轨级，恒 1000，未施加）与 `playbackPcmGainPermille`（唯一的应用侧 PCM 增益）分开报告。应用侧增益只按 usage 取常数上限，**不随任何流音量档位缩放**：`USAGE_MEDIA` = 1.0（1000‰）；`USAGE_VOICE_COMMUNICATION` = 0.25（250‰，−12 dB 上限）。最终响度还需再乘平台流音量——**音量键完全交给平台**（内置扬声器/听筒走 `STREAM_VOICE_CALL`，蓝牙 SCO 走 `STREAM_BLUETOOTH_SCO`；`index=0` 时应用侧也不乘 0，由平台静音）。诊断中的 `playbackVoiceCallVolume*`/`playbackMusicVolume*`/`playbackScoVolume*` 仅作为平台档位证据持续上报。
- **耳机 A/B 实验开关**（持久化于 SharedPreferences，默认关）：关闭 = 变体 A（耳机 `USAGE_MEDIA`）；打开 = 变体 B（耳机改用 `USAGE_VOICE_COMMUNICATION`）。切换经"旧轨排空后重建"生效，仅影响耳机路由的播放 usage，不改采集/路由/AEC。使用 `commit()` 同步落盘；写失败不回显为已切换，读失败回退变体 A。
- `Base64.decode(data, Base64.DEFAULT)` 得到 PCM16LE 字节写入 `AudioTrack`。**采样率变化时**：把旧 run 的尾部播完后 `stop()/release()` 并用新采样率创建新 track（或自行重采样到固定速率但必须保持时长/回执准确）。不能把 24k/48k 数据写进 16k track。
- 播放跟踪：记录每个 run/块的起始帧位置与总帧数；用 `getPlaybackHeadPosition()`（32 位回绕，长通话需处理）或 `AudioTimestamp` 的 `framePosition` 换算已真实播放的帧数。某块的最后一帧已播放 → 发送 `played`。**两段式**：`audio` 帧上的 `scopeEnd:true`（`last:false`，`response.audio.done` 段末，非终态）表示"本段音频已全部投递"；当该 run 收到的块都播完且已见到 `scopeEnd:true` **或**真终态 `audioEnd` → 发送 `playedRun`；**每 runId 至多一次**（`scopeEnd` 已完成发过 `playedRun` 后，迟到的 `audioEnd` 必须被已完成集合去重）。`scopeEnd` 音频帧或 `audioEnd` 的 `dropped>0`，或本地 pending 溢出丢过该 run 的帧 → taint，不发 `playedRun`；只有被打断/放弃的 run 才永久忽略迟到帧。`scopeEnd` 后同 run 续段可重开重播但不再发 `playedRun`。
- 被打断时：`pause()` → 计算已播帧数换算 `playedMs` → `flush()`（清空尚未播放的数据）→ 发送 `interrupt{playedMs,runId,turnId}` → 标记该 runId 已放弃；之后该 runId 的迟到帧直接忽略。`flush()` 只能在暂停/停止状态调用。
- 注意 `AudioTrack.write` 的阻塞/非阻塞模式、欠载（underrun）处理；音频欠载不等于块已播完，回执仍以播放头为准。内层待播队列应有界（Android 当前为 256 块 / 2 MiB，超限丢弃并 taint 该 run）。

### 10.4 令牌存储（Android Keystore）

- 推荐用 AndroidX Security 的 `EncryptedSharedPreferences`（`MasterKey` 使用 Android Keystore 的 AES-256-GCM）或自行用 Keystore AES-GCM 密钥加密后存入 DataStore/SharedPreferences；不要把明文令牌放进普通 prefs/文件/日志。
- 可选：`setUserAuthenticationRequired(true)` 绑定锁屏生物识别（v1 不强制；配对体验优先）。
- Keystore 中持久化的必须是**设备令牌**（`kind:'device'`，扫码兑换所得，无固定过期）；二维码 payload 里的配对令牌（`kind:'pairing'`）只是兑换用的一次性短期凭据，**不要持久化**，只保存在扫码结果的内存里直到兑换完成。
- 扫码/粘贴后的兑换步骤（立即执行）：
  1. 解析并校验配对内容（`parsePairingPayload` 规则），取 `payload.host` 与 `payload.token`（配对令牌）。
  2. 由 `payload.host` 推导 HTTP(S) 基址，`POST /pairing/redeem`，头 `Authorization: Bearer <payload.token>`；body 可省略/空/`{}`（如需覆盖设备名可传 `{"label":"我的手机"}`）。不要附带 owner 凭据；无需 Cookie。
  3. 仅当 HTTP `200` 且 `ok===true`、`record.kind==='device'`、`token` 为 `mlg_` 开头的非空字符串时视为成功：把 `token` 写入 Keystore（覆盖旧设备令牌），记录 `record.id`/`record.label`/`record.createdAt` 供 UI 展示；立即释放配对令牌引用。**配对令牌明文只在这一次请求里出现**，设备令牌明文也只在这个响应里出现一次。
  4. 后续 `/audio` WebSocket 与所有 HTTP 请求只用这枚设备令牌；重连也不再用配对令牌、不再扫码。
- 兑换失败处理：
  - `401 invalid-token`（配对令牌过期/被吊销/无效）：提示用户重新在桌面生成二维码并扫码。
  - `410 already-consumed`：该配对令牌已兑换过；不要重试同一令牌。若本机没有成功保存设备令牌（例如上次响应丢失），只能重新扫码（Host 不保存明文，无法找回）。
  - `400 bad-request` / `415`：修正请求体后可用同一配对令牌立即重试（失败不会消费令牌）。`429`：按 `Retry-After` 退避后重试同一令牌（冷却期内令牌未被消费）。`503`：退避重试。`404`/`405`/`501`：Host 版本不支持该端点，提示升级插件。
  - 网络超时/连接中断时结果不确定：**不要自动循环重放**；可提示用户重新扫码（若首次其实已成功，重放会得 `410`，此时同样只能重新扫码获取新的设备明文）。
- 令牌只用于 `Authorization` 头（或浏览器 fallback 的子协议）；**绝不放在 URL/查询串/通知/剪贴板持久化**。输出日志前统一脱敏（`Authorization`、`bearer.`，以及 `mlg_` 令牌）。
- 常规请求或 WS 收到 `401`/`4401` 时标记**设备令牌**失效（多半是桌面已在设备列表吊销）：停止自动重试，提示用户重新扫码配对，成功后用新设备令牌覆盖 Keystore 中的旧值；不要无限重试。登出/解除配对时清除密文与缓存。

### 10.5 WebSocket / OkHttp

```kotlin
val request = Request.Builder()
    .url("ws://100.x.y.z:17862/audio")       // Tailscale IP；不是公网/局域网地址
    .header("Authorization", "Bearer $token")
    .build()
val client = OkHttpClient.Builder()
    .pingInterval(10, TimeUnit.SECONDS)      // WS 协议层 ping（ws 库自动 pong）
    .build()
val socket = client.newWebSocket(request, listener)
```

- `onMessage(webSocket, text: String)`：解析 JSON；`audio` 帧解码入播放队列；`state`/`transcript`/`audioEnd`/`interaction`/`interactionResolved`/`credential-request`/`credentialRequestResolved`/`error`/`pong` 按 §4 处理。不支持二进制帧（不会收到；若收到按协议错误处理）。
- `onFailure`/`onClosed`：按 §7 的关闭码/异常分类决定是否退避重连；`401` 在 OkHttp 表现为 `onFailure`（HTTP 401 握手失败，`response?.code == 401`），按不可重试处理。TLS/证书错误属于配置问题，应作为终态诊断而非无限重连。
- Android 9（API 28）+ 默认禁止明文 HTTP：`ws://` 属于明文，需要在清单 `android:usesCleartextTraffic="true"` 或 network security config 中放行；可接受的前提是链路已在 Tailscale WireGuard 内，但**不要**因此把网关绑定到公网/局域网接口。客户端应用层应强制 `ws://`/`http://` 仅用于 Tailscale/回环地址。
- `webSocket.send(text)` 线程安全，但 `seq` 的分配和发送必须在单一逻辑顺序上完成（单发送线程或加锁），避免多线程导致 `seq` 乱序被服务器丢弃。
- 心跳：Android 当前同时启用 OkHttp 协议层 ping（10 s）与应用层 `ping`（每 10 s，带 epoch 毫秒时间戳）；超过 8 s 未收到对应 `pong` 判定连接死亡并退避重连。`client-diagnostics` 每 2 s 上报一帧（见 §13.4），同时充当静音/空闲连接的存活信号。
- 使用 `onMessage` 的线程做轻量解析，把音频写入/UI 更新投递到专用线程/主线程，避免阻塞读线程触发服务端背压。

### 10.6 UI/交互要点

- 通话页显示 `state`、转写（实时追加，不持久回放）、静音按钮、打断/停止按钮、挂断入口。挂断走 §3.3 `POST /control/call.stop {"stopHost":true}`（best-effort，独立 IO scope，总预算 2.5 s 含最多一次快速失败重试，外层 3 s 兜底）：无论成功/失败/超时都立即本地清理；失败时在通话页/回到设置页都可见提示"Host 通话可能仍在继续，请在桌面端挂断"（跨服务停止保留，下一次会话开始才清空）。另一端挂断由 `state` 终态帧触发本地清理并给出"通话已在其他设备结束"提示。
- 通话页顶部展示**音频诊断**（仅计数/状态，不含音频内容或令牌）：`receivedAudioFrames`（下行 audio 帧数）、`createTrackSuccess`（最近一次 AudioTrack 创建是否成功）+ 成功/失败次数、`focusRequestResult`（GRANTED/DELAYED/FAILED/UNAVAILABLE）、`focusRetryCount`（自动重试次数）、`mediaVolume/mediaVolumeMax`（当前路由控制流的音量：蓝牙/有线/USB 耳机为媒体音量 `STREAM_MUSIC`，机身扬声器/听筒为通话音量 `STREAM_VOICE_CALL`；UI 按**实际播放轨**的 `playbackUsage` 标注"媒体音量/通话音量"，无轨时显示"尚未建轨，待下一次播放生效"，实际与期望 usage 不一致时明确标注"期望：…，待重建/下一次播放生效"）。诊断卡还可在日志与 `client-diagnostics` 看到实际轨 usage、应用轨级/PCM 增益与三路流音量（见 §13.4）。
- 交互弹窗以 `requestId` 为键；展示 `req.payload` 原始问题/选项（多选/单选/自定义文本）或审批的原始工具名与参数摘要；明确按钮"批准一次"/"拒绝"（审批不得默认选中）；意图审批只渲染固定语义按钮（见 §3.3）。收到 `interactionResolved` 立即关闭并禁用提交；提交返回 `409` 同样关闭并刷新 `GET /interactions`。
- 凭据表单：ref、密码输入（`PasswordTransformationMethod`、禁用自动纠错）、单独的"允许后端模型读取"高危险开关及说明文字；提交后清空内存/控件，仅显示已配置（masked），绝不回显值。`value` 不要写日志/崩溃上报/analytics。
- 音频统计/回执（`played`/`playedRun`/`playedMs`）只用于 Host 播放生命周期，不驱动任何批准/授权 UI。

### 10.7 音频焦点与首播门控

- **先确定路由 usage → 首次申请焦点 → 再启动播放**：`AudioFocusRequest`（`AUDIOFOCUS_GAIN`，与播放轨同源的路由相关 usage（耳机 `USAGE_MEDIA`，机身扬声器/听筒 `USAGE_VOICE_COMMUNICATION`）/`CONTENT_TYPE_SPEECH`，`setAcceptsDelayedFocusGain(true)`）必须在创建/启动 `AudioTrack` 之前申请；启动顺序为 **attach 麦克风路由 → `applyPlaybackUsage(路由 usage)` → 首次 `requestAudioFocus()`（此时即用路由 usage）→ 播放线程**。`PlaybackEngine` 在暂停/永久丢失焦点期间**不 dequeue、不创建、不 `play()` 新 AudioTrack**（Android 12+ 会对无焦点启动的 track 静音）。
- **通话中 usage 变化不破坏播放**：已持有的焦点授权（GRANTED/DELAYED）保持不变（AudioAttributes 对焦点只是建议性，路由/AEC 实际由 AudioTrack 属性决定，usage 切换仍由"旧轨排空后以新 usage 重建下一条轨"完成），只更新期望 usage 与诊断；缓存的请求属性仅在下次自然申请（永久丢失后的用户恢复/重试/下一通）时用新 usage 重建。若当前没有持有焦点，只丢弃未持有的缓存请求，不调用 abandon、不驱动状态机。因此 usage 变化永远不会因重申请失败/DELAYED 清空队列、abandon open run 或硬暂停当前播报。
- `AUDIOFOCUS_REQUEST_DELAYED` → 状态机 `PAUSED_TRANSIENT`：暂停播放但保留焦点申请、ledger 与待播队列，等待系统 `AUDIOFOCUS_GAIN` 回调自动恢复；不产生虚假 `played`/`playedRun`。
- `AUDIOFOCUS_REQUEST_FAILED`（首次）不再终局：进入 `LOST_PERMANENT` 清队列防积压，同时每 ~1 s 有界自动重试申请焦点（默认最多 10 次）；获批后恢复播放。主界面 `onResume`/服务回前台、或用户点"恢复播放"会立即重新申请并重置重试预算；会话关闭时取消重试。
- `AUDIOFOCUS_LOSS`（永久丢失）仍放弃焦点、清账、暂停并提示用户；迟到 `GAIN*` 不自动恢复，需用户/回前台显式恢复。暂时丢失（`LOSS_TRANSIENT`/`CAN_DUCK`）仍自动恢复。
- **首播门控（仅蓝牙目标）**：当本通目标麦克风是蓝牙且路由尚未真正生效时，暂缓创建首条播放 `AudioTrack`，最多约 **2000 ms**（超时无条件放行、照常开播，不报错、不永久静音）；非蓝牙目标不等待、开播时机不变。就绪证据（本次尝试的 SCO `CONNECTED` 广播或 AudioRecord 路由匹配目标，或真实播放轨输出路由为蓝牙设备）需保持约 **250 ms** 稳定窗口才放行；窗口内收到 `DISCONNECTED`/非就绪更新会撤销就绪并继续等待。首次尝试失败后若本通有界重试预算仍有剩余，临时回退到非蓝牙期间也保持门控，直到重试就绪、预算耗尽或 2 秒超时。门控只在首段开播前 arm 一次，放行后不再重新 hold（中途掉线重连不打断正在播放的语音）。等待期间收到的 PCM 帧进入既有有界 FIFO，开播后按到达顺序播放并正常产生回执，不丢帧、不乱序。

---

## 11. 安全清单与已知边界

- 不绑定 `0.0.0.0`/`::`；仅回环 + 可选显式 Tailscale IP（两个独立 server）。
- 所有 HTTP 与 WS 路由强制认证：常规 HTTP 与远程 WS 只接受**设备令牌**（`kind:'device'`；无 `kind` 的旧记录视为设备）；**唯一例外**是 `POST /pairing/redeem`，以二维码里的短期配对令牌本身作 Bearer（配对令牌不被任何其他 HTTP 端点或 `/audio` WS 接受；设备令牌也不能用于兑换）。桌面本地音频 WS 额外接受仅回环可用的短时一次性 ticket（§2.3）。未知路径/错误方法也先认证（HTTP）；失败不泄露内部信息。无 Cookie、无长期 URL token（仅回环 `?ticket=` 这一例外）、无 CORS 通配。
- 配对令牌一次性兑换：短期（默认 15 分钟 TTL）且只能换一次；兑换在 Host 令牌存储的同一队列里原子完成"校验未吊销/未过期/未消费 → 铸新设备令牌（新 id、同 label、无过期）→ 旧配对记录标 `consumedAt`+`revokedAt` → 单次原子写盘 → 递增吊销 epoch/清缓存"。并发重复兑换只有一个成功，其余 `410 already-consumed`。旧配对 `record.id` 与设备 `record.id` 不同。`/pairing/redeem` 除 401/410 外的失败不消费令牌；同源失败计入认证限流（429）。
- 除 `POST /pairing/redeem` 外，POST 强制 `application/json`（同时构成对简单跨站表单 CSRF 的缓解）；body 严格限长；凭据值不回显/不落日志/不走 WS。
- WS 入站逐帧校验（令牌连接每帧做 revocation epoch 比较，见 §2.4）；错误不致命；单帧与音频块大小受限；慢客户端有界队列丢旧帧，不会无限占用内存。
- 令牌吊销：HTTP 每请求校验；WS 在令牌被吊销时立即关闭绑定该令牌的连接，入站每帧比较 revocation epoch（变化即完整令牌校验），默认 1 s 的入站节流复查与 30 s 周期复查仅作兜底；`4401` 后强制终止不配合关闭握手的对端。设备令牌吊销后手机下一次 HTTP/WS 即 `401`/`4401`，必须重新扫码兑换新的设备令牌；配对令牌兑换成功同样立即作废（`consumedAt`+`revokedAt`）并触发 epoch。
- 源白名单是粗粒度加固，不是身份认证；经代理时 `remoteAddress` 不可靠。身份 = 插件令牌 + Tailnet ACL/设备访问控制。
- 浏览器 fallback（子协议带令牌/ticket）只解决了浏览器无法设置 WS 头的问题；网关不提供页面/静态资源/CORS。桌面本地音频由 DSH 本机 Web UI 发起、仅回环 ticket 可用；面向远程设备的浏览器入口不在首版范围内。
- 回执（`played*`/`interrupt`）不持久化、不重传；网关不做音频转码/混音/回声消除；只支持 PCM16 单声道，无 Opus/WebRTC/视频。
- 手机/PC 双端竞速应答由 Host 裁决；网关只做形状校验、转发、结果广播与去重。
- 凭据明文不进入语音、转写、字幕或日志；`MOSS_LIVE_API_KEY` 不进入"后端模型可读"范围（§3.3 `POST /credentials`）。每个凭据的 `allowBackendModelRead` 独立且默认关闭。
- MOSS 文本模型预检（`mossLlm.preflight` / `mossLlm.status`）仅 owner 可调用；启动时不发请求，只有手动触发才访问 `https://api.moss.cn/v1`（或经校验的 https/回环 http 覆盖地址）。`MOSS_LIVE_API_KEY` 只在 `Authorization` 头使用；结果只含元数据，不含 key、提示词、模型输出或上游正文。

---

## 12. 附录：Host 侧端口与 RPC（维护者参考）

### 12.1 端口与源码索引

- 网关通过一组 Host 侧端口与管理器交互：读取通话状态、提交上行音频、接收下行音频块与转写行、接收状态变化、打断、静音、读取待处理交互并提交应答、写入凭据、接收交互新增/已解决通知，还可选地处理播放回执、run 音频结束通知、开始/结束通话、通话状态查询、上行诊断上报与客户端诊断上报；日志由 Host 侧记录。令牌侧端口负责校验令牌，并可提供吊销 epoch、令牌吊销通知，以及配对令牌兑换（输入配对令牌与可选 `label`，返回 `{token, record}`）；兑换失败时以稳定 `code`（`invalid-token`/`already-consumed`/`expired`/`revoked`/`not-pairing-token`）反馈。
- 网关实现位于 `src/gateway/`；令牌记录（含 `kind`/`consumedAt`、创建、列表、校验与配对兑换）由 Host 持久化层维护；`tokens.json` 只存 sha256。
- §1/§4/§6 引用的端口、背压、限流、心跳超时默认值，均为网关构造时的默认取值。
- 相关 owner-only RPC（通道 `/moss-concertante`）：`state`、`call.start`、`call.stop`、`call.mute`、`call.interrupt`、`sessions.list`、`sessions.select`、`tasks.list`、`settings.get`、`settings.set`、`credentials.list`、`credentials.set`、`credentials.delete`、`credentials.toggleBackendRead`、`credentials.dismissRequest`、`tokens.list`、`tokens.create`、`tokens.revoke`、`pairing.qrcode`、`gateway.candidates`、`audio.ticket`、`interaction.pending`、`interaction.answer`、`voices.list`、`voices.verify`、`voices.preview`、`mossLlm.preflight`、`mossLlm.status`。
- MOSS 文本模型预检 RPC：`mossLlm.preflight` 依次执行 `GET {baseUrl}/models` 与一次最小 JSON chat（`thinking:{type:'enabled'}`、`stream:false`、可带 `response_format:{type:'json_object'}`；默认 `baseUrl = https://api.moss.cn/v1`、模型 `nex-n2.6`）；`mossLlm.status` 返回最近一次完成结果（仅内存）或 `{ok:false, errorCode:'not-run'}`。两者均 owner-only、只读、只返回元数据（`baseUrl`、`model`、`modelVisible`、`chatOk`、`latencyMs`、`usage`、`finishReason`、`errorCode`）。失败码：`http-<status>`/`timeout`/`network`/`bad-json`/`empty-content`/`missing-key`/`bad-config`/`model-not-visible`。启动时不发任何请求；目前只是连接预检，语音链路行为未改变。
- `audio.ticket` 签发 `{ticket, expiresAt, ttlMs, port, running, path:'/audio', loopbackOnly:true}`；`gateway.candidates` 返回 `{candidates:[{address, family, interface}], port, running, addresses, tailscaleEnabled, tailscaleAddress, autoToken}`（`autoToken` 明文只交付一次）；`pairing.qrcode` 铸 `kind:'pairing'` 令牌并返回 `v1` 配对内容、`record`（含配对 `record.id`）、`expiresAt`、`ttlMs`、`redeemHint`、`host`、`warn`/`warning` 等可达性信息。
- 启动/释放：启动后返回实际监听地址（`addresses` 可随时读；`port` 为实际回环端口）；释放幂等：关闭全部 WS（1001，宽限期后 `terminate`）、关闭 HTTP server、反注册全部 host 监听、清理定时器；另有诊断计数可供读取。只有 `tokenConnections>0` 才算有远程手机在线，回环 ticket 的桌面音频连接不计入。

### 12.2 音频与回执钩子

- 下行音频块为 `{data:Buffer, sampleRate:number, chunkId:string, runId:string, turnId:string, last:boolean, scopeEnd?:boolean}`。Host 收到 MOSS `response.audio.done` 时立即把持有的末块以 `last:false, scopeEnd:true` 刷出（不发 `audioEnd`、不标记 run 终态）；`last:true` 只在整 run 真终态的最后一块上；末块已在 `scopeEnd` 刷出时，Host 可通过可选通知（携带 `runId`）让网关发独立的 `audioEnd`（每个 run 至多一次；打断/挂断/teardown 同理）。网关为每个连接在 `audioEnd` 上按需附 `dropped>0`，并在带 `scopeEnd:true` 的音频帧发送时按该连接当时已累计的 `dropped` 附上（该计数在发送时按当时累计值取值；不消耗计数）。
- 播放回执事件是可选处理：`{kind:'played',runId,turnId,chunkId}`（`turnId` 可缺失/空串）/ `{kind:'playedRun',runId,turnId?}` / `{kind:'interrupted',playedMs,runId?,turnId?}`。未实现时回执被静默忽略。
- Host 兜底回执：宽限期默认 5000 ms，可配置为 `0` 关闭。Host 把末块以 `scopeEnd` 刷出后启动按 run 的定时器；收到真实 `playedRun` 回执即清除它；到期仍无真实回执则代发 `playback.completed`（同一 run/turnId）并记为自动补发，此后迟到的真实 `playedRun` 被去重；`interrupted`/终态/打断/teardown 清除定时器。到期发送失败且通话仍在时，按同一 run/turnId 再排一个宽限期重试。
- 转写行除 `{role,text,at}` 外，Host 侧还附带仅内部使用的元数据 `callId?:string`、`final?:boolean`、`runId?:string`、`turn?:string`、`revision?:number`（`callId` 标识该行所属通话，仅内部用于缓冲跨通话清空；定稿行 `final:true`；`output.transcript.updated` 实时助手草稿 `final:false` + `runId`；用户 turn 行带 `turn`，草稿 `final:false`，`done`/`revised` 为 `final:true` 且 revision 递增）。网关只把 `{type:'transcript',role,text,at}` 加上可选的 `turn`（仅当行带 turn）发上线，`revision/final/runId/callId` 不上线。

---

## 13. 转写 turn 状态机、诊断与回溯

### 13.1 `transcript` 帧的 `turn` 契约（Android 对接）

- **字段类型**：`transcript` 帧的**可选** `turn: string`。它的值是"本通通话内全局唯一"的折叠键 `<sessionGen>:<原始 MOSS turn>`（如第一段 MOSS 会话的 turn `"1"` → `"1:1"`；`session_expired`/`sameSession=false` 后新 MOSS 会话 turn 重新从 `"1"` 开始时 `sessionGen` 自增 → `"2:1"`）。原始 MOSS turn（`"1"`、`"11"`）只保留在 Host 诊断 `userTranscripts[].rawTurn`，不上线、不参与折叠。`sessionGen` 是 Host 管理器实例级单调递增：每开一通新通话 +1，通话内检测到 MOSS 会话变化（`session_expired`/`sameSession=false`）时再 +1，**不会**每通重置为 1。因此 turn 键不仅跨 MOSS 会话唯一，也跨通话唯一；同通话内 `updated/done/revised` 仍共享同一 turn 键。`<sessionGen>:<rawTurn>` 总长不超过 64；Host 在源头把原始 turn 确定性截断到 ≤56 字符（留出前缀；真实 MOSS turn `"1".."11"` 不受影响），极端情况下回退为固定宽度哈希键（`g` + 40 位 sha256 十六进制）。`revision`、`final`、`runId`、`previous` 都**不上线**。
- **替换语义**：带 `turn` 的帧表示"把 `(role, turn)` 那一行替换成这个 `text`/`at`"，不是追加一条新对话。`role:'user'` 的 `updated` 草稿（`final:false` 内部）、`done` 定稿、`revised` 修订文本都使用同一 `turn`，所以客户端按 `(role,turn)` 原地覆盖气泡即可；`at` 是该 turn 首次被 Host 见到的时间，跨版本稳定。**没有 `turn` 的帧保持现有追加语义**（旧 Host/旧式合成帧、助手行）。
- **`updated` 文本非单调**：草稿文本可能缩短或整体重写，也可能带上一 turn 的残留前缀。Host 对每个 turn 的草稿**整体替换**，绝不追加、绝不跨 turn 累计、不假设前缀稳定；下游也必须整体替换同一 `(role,turn)`。`done` 才是该 turn 的干净最终文本。Host 在展示层（仅 `updated` 草稿）剥离同一 `sessionGen` 内已确认 turn 的已知整句前缀（只影响实时字幕，不改 MOSS 原始语义，`stalePrefixStripped` 计数）；只含残留前缀的草稿不下发。
- **`done`**：`input.transcript.done {text, turn}` 确认该 turn，保存唯一 `turn` 键，`at` 取首次见到该 turn 的时间（来自 `updated`/`done`/`revised`/`completed`/`response.created` 中最早者）。`done.text` 为空时不再回退最后草稿定稿——该 turn 保持未确认（不 emit final、不落盘，计 `doneEmptyTextIgnored`），之后收到非空 `done` 仍可正常定稿。重复且文本相同的 `done` 忽略。若该 turn 已确认且见过 `revised`，迟到的重复 `done` 文本与当前修订不同则忽略（不覆盖、不升 revision，计 `doneIgnoredAfterRevision`），保证修订单调。
- **`revised`**：`input.transcript.revised {text, previous, turn}` 按唯一 `turn` 键原地替换已确认条目，不新增对话；`previous` 仅用于 Host 内部一致性校验（`revisedPreviousMismatch` 计数）与长度审计，不落盘明文差异、不上线。`revisedWithNoPriorDone` 允许乱序/缺 `done` 时仍建立条目并计数；修订后的文本不会被迟到的旧 `done` 回退。
- **`input.completed`**：按 `turn` 关联 `outcome`（如 `response`/`no_response`）与 `run_id` 仅用于诊断。`input.speech.started/stopped` 时刻同样只进诊断；`response.created` 按 `kind` 区分：`backchannel` 在 `done` 之前到达，**不能**当成输入已定稿；只有 `kind:"speech"` 计入 `revisedAfterResponseCreated` 的时间差。`session.resumed` 可能滞后到 `done` 之后约 0.4–0.5 s，Host/客户端不得等 resumed 才显示字幕。
- **旧行为兼容**：不带 `data.turn` 的 `input.transcript.done`（例如只有 `turn_id` 的旧式/合成帧）走原 append-only 路径：事件与落盘行都不带 `turn/revision`。

### 13.2 JSONL 折叠、RPC 与版本门槛

- `transcripts/<callId>.jsonl` 仍**只追加**：`done` 与每次 `revised` 各追加一行带 `turn`（唯一键 `<sessionGen>:<rawTurn>`）/`revision` 的行（草稿不落盘），保留完整审计轨迹。读取通话 JSONL 时按 `(role, turn)` **折叠为一条**并保持首次出现的位置；两者都带 `revision` 时高 revision 胜出（晚追加的低 revision 行不会回退该行），revision 相等或任一方缺失时由后追加者胜出；没有 `turn` 的行（旧记录、助手行）按文件顺序原样返回。写入时接受可选 `turn`（非空字符串 ≤64）与 `revision`（非负安全整数）。
- **版本门槛**：升级后新写入的 JSONL 会包含同一 turn 的多行（done + revised）。旧版本读端不会按 turn 折叠，会把这些行显示成多条重复对话；要读取新格式必须使用带 turn 折叠的 Host/读端。它们仍能解析这些行（未知字段被忽略），只是会重复显示。线上同理：旧 Android 客户端不认识可选 `turn` 字段，会把草稿/定稿/修订当多条追加行；按 `(role,turn)` 替换的新客户端才能正确合并。没有 `revised` 时通常只有 `done` 一行落盘，但 `updated` 草稿仍会作为多条 `transcript` 帧下发，旧客户端会看到多行草稿字幕。
- RPC `state.recentTranscript`：用户 turn 行按 `turn` upsert（同一 turn 只保留最新文本与 revision，保持首次出现位置，最多 50 条）；助手带 `runId` 的行仍按 `runId`+`at` 合并，无 turn 的旧式行仍追加。Host 在状态进入 `connecting`/`idle`/`offline`/`error` 时立即清空这张环形缓冲；同时检测每行所属通话的内部标记，与当前缓冲不同的行到达时先整表清空再写入（该标记不上线、不在条目形状里）。因此 `recentTranscript` 只包含当前通话字幕。条目形状 `{role,text,at,turn?,revision?}`。
- 网关重连快照对同一 turn 只重放最新文本；`transcript` 帧仍是 `important` 优先级；状态进入 `connecting`/`idle`/`offline`/`error` 或内部 `callId` 变化时清空网关缓冲（重连不重复、不混入上一通）。

### 13.3 诊断分层与网关侧上行计数

**两类"截断"的可观测证据**：

1. **流内静音空洞**（采集 overrun 缺样本，或有人补零帧）：VAD 会在连续约 0.5 s 的静音量级处截断；此时 `seq` 连续、网关看不到异常，只能靠 Android 侧 overrun/补零/rebuild 计数（§13.4 `capture`）印证。
2. **整帧缺失/整段没到**（丢帧、未发送、背压丢弃）：不触发 VAD 端点，但 `done` 只覆盖已收到的音频，缺失部分永久丢失。网关 `gaps`（客户端→网关跳号）与 Host 管理器/连接的 dropped/shed 是这条链路的可见证据；客户端应同时上报本地发送帧数、seq、overrun 计数与补零帧数以便对齐。

Host 侧**不**在 `session.paused` 时门控上行：paused 待机态上行仍透传给 MOSS。

**网关（诊断快照的 `uplink` 部分）**：

- 顶层与每连接 `connections[]`（当前连接 + 最近 16 个已关闭连接的 `open:false` 快照，含 `id/remote/auth/open/openedAt/closedAt?/lastSeq/counters/muted/explicitMuted/voiceActive/lastVoiceAt/voiceOnsetAt/lastRms/noiseFloorRms/speechRms/voiceFrames/classifiedAsNoiseFrames/noiseFloorUpdatedAt/voiceThresholdRms/rmsStdDev/rmsCoefficientOfVariation/crestFactor/rmsHistoryFrames/lastVoiceClass/lastNoiseReason/steadySignal/steadySignalSince/dynamicSpeechEver/steadyHeld/voiceSummary/challengeFrames/challengeConfirmed/selected/notSelectedFrames/mutedFrames/closeReason?`；关闭的连接带 `closeReason`：`closed` / `superseded` / `idle-timeout` 等）：顶层另有 `globalMuted` 与 `mutedConnections`（**有效**静音汇总，诊断专用；WS `state` 帧不含它）。
- 计数：`received`（到达网关入站音频处理的 audio 帧，含被拒；连接已关闭/disposed 或令牌复查失败而在进入 audio 校验前被丢弃的帧不计入 `received`，分别只计 `rejected.closedOrDisposed` / `rejected.tokenCheckError`）、`accepted`（通过校验并推进 `lastSeq`）、`forwardedToHost`（交给 Host 上行入口的次数，含唯一连接直通、仲裁选定帧与交接时移入的预滚帧）、`droppedByMute`（通过校验但有效静音而被丢弃的上行帧）、`droppedByArbitration`（通过校验但未被选中/仍在预滚等待而被丢弃的上行帧；预滚交接时相应递减并计入 `forwardedToHost`）、`bytes`（被接受帧解码后的 PCM16 字节数）。`accepted = forwardedToHost + droppedByMute + droppedByArbitration`。
- `rejected`：`seqNonInt` / `seqNotIncreasing` / `badBase64` / `invalidLength`（解码后奇数长度）/ `empty`（空 data 或解码为空）/ `oversized`（>1024 字节）/ `tokenCheckError`（令牌复查失败或无效）/ `closedOrDisposed`。
- `gaps`：`gapsCount`、`missingFrames`（`seq > prevSeq+1` 时累加 `seq-prevSeq-1`）、`maxGap`、`lastGapAt`。首帧与重连后水位清零不产生缺口。
- `host`：`accepted`（Host 上行入口返回 `true`/`{accepted:true}`）、`rejected` + `rejectedByReason`（布尔 `false` 记 `returnedFalse`；结构化 reason 如 `muted`/`noConnection`/`connectionReturnedFalse`/`threw`/`disposed`）、`threw`、`unknown`（旧 Host 返回 `undefined/void`，**绝不算送达**）。`forwardedToHost`/`host.accepted` 只表示交给 Host/连接接受发送尝试，**不表示 MOSS 收到**。
- `arbitration` 汇总：`{switchCount, lastSwitchAt, selectedConnectionId, mode, unmutedConnections, globalMuted}`，`mode` 为 `none`/`single`/`arbitrated`；`switchCount` 为选中源变更次数（首次选中计入，每切换到另一条连接 +1，变为无源不计数）。
- 每连接语音/仲裁字段为诊断用途（无音频内容/设备名/令牌），包括 `voiceActive`（1.2 s 语音保持窗口内且有语音能量；静音时 false）、`lastVoiceAt`、`voiceOnsetAt`、`lastRms`、`noiseFloorRms`、`speechRms`、`voiceFrames`、`classifiedAsNoiseFrames`、`challengeFrames`/`challengeConfirmed`、`selected`/`notSelectedFrames`/`mutedFrames`、`lastVoiceClass`、`lastNoiseReason`（`none`/`belowAbsolute`/`belowFloor`/`steadySignal`/`stationary`）、`steadySignal`/`steadySignalSince`/`dynamicSpeechEver`/`steadyHeld`、`voiceSummary`。
- 计数按 Host 通话复位：网关在 Host 状态进入 `connecting`（新通话，不是 `reconnecting`）时清零汇总/每连接计数与已关闭历史。网关把音频热路径的上报合并节流为约每 1 s 一次（连接关闭时立即上报一次），并捕获跳号 `warn`。

**连接层（Host 诊断的 `diagnostics.connection` 部分）**：发送计数 `attempted/sentOk/shedBackpressure/sendCallbackError/sendThrew/notAttached/socketClosedOrAbandoned/notOpenOrClosing/fatal/invalidFrame`、`controlSendCallbackError`/`controlSendThrew`、`bufferedAmount {max,last}`、`shed {totalFrames,totalBytes,estimatedLostMs,lastAt,lastBufferedAmount,sample,continuousCurrentMs,continuousMaxMs,windowFrames,windowBytes,windowStartedAt,warnCount}`、`sendCallback {ok,error,avgLatencyMs,maxLatencyMs}`、`events[]`（最近 64 条）、`timeline[]`（最近 200 条）、`reconnects{...}`、`paused{...}`、`state/socketId`。这些字段只用于维护者诊断，不是客户端契约。

**Host 管理器（Host 诊断的 `diagnostics` 部分）**：`uplink {in,sentOk,dropped{disposed,noConnection,connectionReturnedFalse,threw,invalidFrame},preroll{...}}`（`preroll` 上限 3000 ms / 96000 字节 / 300 帧，重连/重新 attached 时按序重放；只存真实 PCM16，绝不补零/静音）；`moss {framesByAction, inputTranscript{updated,done,revised}, inputCompleted{...}, inputSpeech{...}, responseCreated{...}, userTranscripts[], revisedWithNoPriorDone, doneOverwrittenByRevision, doneIgnoredAfterRevision, doneEmptyTextIgnored, stalePrefixStripped, revisedAfterResponseCreated, foregroundToolCalls[], ...}`（`framesByAction` 统计所有入站 action；`userTranscripts[]` 每条 `{rawTurn,turnKey,sessionGen,textLen,previousLen,isChanged,doneSeen,revisedSeen,updatedSeen,confirmed,revision,revisedAt,previousMatched,completed{outcome,runId,at},backchannelCreatedAt,speechCreatedAt}`，只有长度/时间/ID，没有文本）；`connection`、`gatewayUplink`、`clientDiagnostics`（见 §13.4）。诊断从不包含音频字节、转写文本、令牌或 API key。
- `host.moss.foregroundToolCalls[]`：最多 64 条的有界环形，**同时包含语音控制工具与直供工具调用**。每条 `{at,name,callId?,responseId?,durationMs,found,argsValid,ok,outputChars,submitted,errorCode?}`：`name` 是 MOSS 实际调用的名字/别名；直供条目的 `errorCode` 是执行器状态码（如 `timeout`/`stale`/`approval-required`），与控制工具的路由码（如 `unknown-tool`/`invalid-arguments`/`tool-threw`/`submit-*`）语义不同。不记参数与正文。
- **诊断落盘**：每通诊断写入独立文件 **`diagnostics/<callId>.json`**；`calls.json` 的 `CallRecord` 不内联大字段（旧记录中内联的 diagnostics 在下次加载通话列表时自动迁移到独立文件并从 `calls.json` 删除）。文件内容为 `{schema:'moss-concertante/call-diagnostics/v1',generatedAt,callId,host:{counters,uplink,moss,connection},gateway,clientDiagnostics}`。通话中由网关/客户端上报触发约 1 s 合并节流写入；teardown 在结束通话前再写一次最终快照。保留期跟随通话索引：达到 `maxCalls` 上限淘汰或删除通话时一并删除其 transcript 与 diagnostics 文件。

### 13.4 Android `client-diagnostics` 上报与落盘

- **帧契约**：Android 经 `/audio` WS 发送 JSON 文本帧（UTF-8，不压缩，约 1 KB，无 seq/签名）：

  ```json
  {"type":"client-diagnostics","schema":"moss-concertante/client-diagnostics/v1","v":1,"final":false,"at":<epochMs>,"uptimeMs":<int>,"uplink":{...},"capture":{...}}
  ```

  每 2 s 一帧周期快照（**累计值、非增量**；Host 用最新帧整体替换，不累加），通话正常结束关 socket 前发一帧 `final:true`。`at` 为客户端墙钟 epoch ms，`uptimeMs` 自本会话诊断起点。`final` 必须为布尔；`at`/`uptimeMs` 为非负安全整数；`uplink`/`capture` 必须为对象。
- **通用校验规则**：`schema`/`v` 必须精确匹配，`final`/`at`/`uptimeMs` 为必需；`uplink`/`capture` 的每个已知字段**独立校验**（整数必须是安全整数且满足各自下界/上界；未知字段静默丢弃）。单个字段非法/越界只丢该字段本身，其余计数与非数值字段照常接受，绝不因单个字段丢整帧；仅封装字段非法或缺失/非对象的 `uplink`/`capture` 整帧静默忽略，**绝不回 `bad-frame`**。合法帧交给 Host 的客户端诊断处理，以最新帧整体替换并节流落盘到诊断文件的 `clientDiagnostics` 段。不携带音频/文本/token/设备名。

#### `uplink`（30 个字段；全部为非负安全整数，仅 `lastSeq`/`allocatedSeq` 可为 `-1`，无上界）

| 字段 | 含义 |
| --- | --- |
| `capturedFrames` | 采集并进入上送管线的帧累计数。 |
| `sentOk` | 成功交给 `ws.send` 的帧累计数。 |
| `sentBytes` | 成功交给 socket 的 PCM 字节总数。 |
| `queueFrames` | 当前实时发送队列中的帧数。 |
| `queueMs` | 当前实时队列对应的音频时长（毫秒，按 32 字节/ms 折算）。 |
| `maxQueueBytes` | 实时队列 PCM 字节数高水位。 |
| `queueAtDrop` | 最近一次队列丢弃时的队列字节数。 |
| `dropNotReady` | 传输未就绪期间丢弃的帧数（预滚环淘汰/关闭时丢弃）。 |
| `dropMuted` | 本地静音时丢弃的帧数（不消耗 `seq`）。 |
| `dropNoSocket` | 无可用 socket 时丢弃的帧数（消耗 `seq`）。 |
| `dropBackpressure` | 背压/拥塞时丢弃的帧数。 |
| `dropEncodeError` | base64/JSON 编码失败（或 PCM 结构非法）的帧数（消耗 `seq`）。 |
| `dropSendFalse` | `ws.send` 返回 false 或抛错的帧数（消耗 `seq`）。 |
| `dropQueueOverflow` | 实时队列满时淘汰最旧帧的次数。 |
| `droppedOverflowMs` | 队列溢出丢弃帧代表的音频时长（毫秒）。 |
| `droppedBackpressureMs` | 背压丢弃帧代表的音频时长（毫秒）。 |
| `droppedNotReadyMs` | 未就绪丢弃帧代表的音频时长（毫秒）。 |
| `prerollFrames` | 预滚环当前帧数。 |
| `prerollBytes` | 预滚环当前字节数。 |
| `prerollFlushedFrames` | 恢复连接后从预滚环回放的帧数。 |
| `prerollDroppedFrames` | 预滚环中丢弃的帧数（淘汰/过旧/关闭），计入 `dropNotReady`。 |
| `prerollCapacityMs` | 预滚容量（毫秒，Android 为 3000）。 |
| `seqGapCount` | 发送时 `seq` 跳过已分配未发送值的次数。 |
| `seqSkippedTotal` | 发送时跳过的 `seq` 总数。 |
| `lastSeq` | 当前/上一条连接上实际交给 OkHttp 的最后一个 `seq`；尚未发送过为 `-1`。 |
| `allocatedSeq` | 当前连接上已分配的最后一个 `seq`；刚打开/未就绪时为 `-1`。 |
| `reconnectCount` | 重连次数。 |
| `connectionCount` | 连接代际累计数。 |
| `notReadyTotalMs` | 传输未就绪累计时长（已结束窗口 + 当前窗口，毫秒）。 |
| `maxNotReadyMs` | 单次传输未就绪的最长时长（毫秒）。 |

#### `capture` 数值字段（`Long` 计数；默认下界 `0`，下表中「-1」表示该字段允许并可能上报 `-1`，其余不接受负值；「上界」为 Host 的闭区间上界，未注明则仅受安全整数上界约束）

**采集与读循环**

| 字段 | 取值/含义 |
| --- | --- |
| `framesProduced` | ≥0；采集管线产生的帧数。 |
| `samplesProduced` | ≥0；采集管线产生的采样数。 |
| `actualRate` | ≥0；实际采集采样率（Hz）。 |
| `overrunCount` | 可为 `-1`；AudioRecord overrun 次数，平台不暴露时为 `-1`。 |
| `readCalls` | ≥0；读调用次数。 |
| `readZero` | ≥0；读到 0 字节的次数。 |
| `readErrorsDeadObject` / `readErrorsInvalidOperation` / `readErrorsBadValue` / `readErrorsOther` | ≥0；对应异常分类的读错误次数。 |
| `readDtMaxMs` | ≥0；读调用间隔最大值（毫秒）。 |
| `readDtOver40` / `readDtOver60` / `readDtOver100` / `readDtOver150` | ≥0；读间隔超过 40/60/100/150 ms 的次数。 |
| `frameIntervalMaxMs` | ≥0；相邻产出帧间隔最大值（毫秒）。 |
| `startToFirstFrameMs` | 可为 `-1`；启动到首帧的毫秒数，尚未产生首帧时为 `-1`。 |
| `rebuildCount` | ≥0；采集重建次数。 |
| `retryCount` | ≥0；采集重试次数。 |
| `lastRebuildGapMs` | 可为 `-1`；最近一次重建的真实采集空洞（仅正数毫秒；无空洞/未知为 `-1`）。Host 为兼容旧客户端另接受 `-60000..∞`，Android 只发正数或 `-1`。 |
| `lastRebuildOverlapMs` | ≥0；make-before-break 新流首帧早于旧流尾部结束的重叠时长（毫秒），无重叠为 `0`。 |
| `cumulativeGapMs` | ≥0；累计采集空洞时长（毫秒）。 |
| `chunkerTailFlushedBytes` | ≥0；停止时刷出的尾部字节数。 |
| `chunkerDiscardedBytes` | ≥0；组帧丢弃的字节数。 |
| `bufferedNewDroppedFrames` | ≥0；新源帧因重叠缓冲上限被丢弃的帧数。 |
| `duplicateDroppedFrames` | ≥0；切换时丢弃的重叠重复帧数。 |
| `duplicateDroppedMs` | ≥0；切换时丢弃的重叠 PCM 毫秒数。 |
| `newCandidateTimeouts` | ≥0；新候选在超时前未产生可用首帧而被取消的次数。 |
| `unusableCandidateFrames` | ≥0；就绪前被拒绝的候选帧数。 |

**采集/播放路由、AEC、SCO 与静音采集**

| 字段 | 取值/含义 |
| --- | --- |
| `source` | ≥0；`MediaRecorder.AudioSource.*`，`0` = 尚未创建。 |
| `routedDeviceType` | 可为 `-1`；`AudioDeviceInfo.TYPE_*`，`-1` = 未知。 |
| `routedDeviceId` | 可为 `-1`；录音路由设备 id，`-1` = 未知。 |
| `audioMode` | 可为 `-1`；`AudioManager.MODE_*`，`-1` = 未知；保留本通最近一次通话中的非 NORMAL 模式（`audioModeRetained` 标明）。 |
| `audioModeRetained` | 0..1；`1` = `audioMode` 是保留值（当前实时读为 NORMAL/未知），`0` = 实时值或从未读到。 |
| `aecAvailable` / `aecRequested` / `aecEnabled` | 0/1；`AcousticEchoCanceler` 是否可用 / 是否创建请求 / 是否读回 enabled。 |
| `aecSessionId` | 可为 `-1`；显式效果绑定的 `AudioRecord.audioSessionId`，`-1` = 无录音。 |
| `playbackUsage` | ≥0；当前实时播放轨的 `AudioAttributes.USAGE_*`（`0` = 当前无播放轨，`1` = `USAGE_MEDIA`，`2` = `USAGE_VOICE_COMMUNICATION`）。 |
| `playbackContentType` | ≥0；`AudioAttributes.CONTENT_TYPE_*`（`1` = `CONTENT_TYPE_SPEECH`）。 |
| `outputSampleRate` | ≥0；设备主输出采样率（Hz，`0` = 未知；不是 SCO 链路速率）。 |
| `scoBandwidth` | 可为 `-1`；`-1` = 未知/非 SCO/样本不足，`0` = 窄带 8k CVSD 上采样，`1` = 宽带 mSBC 16k（启发式）。 |
| `mutedReadBuffers` | ≥0；静音期间 `AudioRecord` 返回的读缓冲次数。 |
| `mutedSamplesDiscarded` | ≥0；静音期间读到的 PCM 采样数（仍重采样/切帧，在入队前丢弃，不编码不发送）。 |
| `mutedCapturingMs` | ≥0；上述采样按实际采集率折算的毫秒数。 |

**SCO 广播与首播门控**

| 字段 | 取值/含义 |
| --- | --- |
| `scoLastState` | 0..4；最近一次 SCO 广播：`0` none、`1` ERROR、`2` DISCONNECTED、`3` CONNECTING、`4` CONNECTED。 |
| `scoLastStateAt` / `scoConnectingAt` / `scoConnectedAt` / `scoDisconnectedAt` / `scoErrorAt` | ≥0；上述广播的 epoch 毫秒，`0` = 从未。 |
| `scoConnectingCount` / `scoConnectedCount` / `scoDisconnectedCount` / `scoErrorCount` | ≥0；各类 SCO 广播次数。 |
| `routeEvCount` | 0..16；`routeEv0..15` 中有效条目数（旧→新）。 |
| `lastRouteFailureAt` | ≥0；本通最近一次蓝牙路由失败的 epoch 毫秒（同一时间基准），`0` = 本通尚无失败。 |
| `sdkInt` | ≥0；`Build.VERSION.SDK_INT`。 |
| `speakerphoneOn` / `isBluetoothScoOn` | 可为 `-1`；`1` 开、`0` 关、`-1` 未知/读取失败（实测值）。 |
| `commDeviceType` | 可为 `-1`；`AudioManager.communicationDevice?.type`（API 31+），`-1` 无/不支持/未知。 |
| `outputRoutedDeviceType` / `outputRoutedDeviceId` | 可为 `-1`；**真实播放轨** `AudioTrack.getRoutedDevice()` 的 type/id；`-1` = 本通从未采样到真实播放轨。 |
| `outputRoutedRetained` | 0..1；`1` = `outputRouted*` 是本通最近一次真实采样的保留值（当前无实时轨/读取失败），`0` = 实时值或从未采样。 |
| `btCandidateAtAttach` | 可为 `-1`；`-1` 未知，`0/1` 表示 attach 时是否存在蓝牙候选设备。 |
| `playbackGateWaitedMs` | ≥0；首播门控实际等待毫秒数（已放行为最终等待时长，等待中为当前已等待时长；`0` = 未等待）。 |
| `playbackGateTimedOut` | 0..1；`1` = 本次等待由超时放行。 |

**播放增益、流音量、PCM 电平与 usage/输出证据**

| 字段 | 取值/含义 |
| --- | --- |
| `playbackTrackGainPermille` | 可为 `-1`；`-1` = 无播放轨；有轨恒为 `1000`（轨级增益未施加）。 |
| `playbackPcmGainPermille` | 可为 `-1`；`-1` = 无轨；`0..1000` 的唯一应用侧 PCM 增益层：`USAGE_MEDIA` 恒 `1000`，`USAGE_VOICE_COMMUNICATION` 恒 `250`；不含平台流音量。 |
| `playbackGainCapPermille` | 可为 `-1`；`-1` = 无轨；`1000` 媒体 / `250` 通话上限。 |
| `playbackVoiceCallVolume` / `playbackVoiceCallVolumeMax` | 可为 `-1`；语音通话音量档位/最大值，`-1` = 读取失败/未知（`0` 是真实静音档）。 |
| `playbackMusicVolume` / `playbackMusicVolumeMax` | 可为 `-1`；媒体音量档位/最大值，`-1` = 读取失败/未知。 |
| `playbackScoVolume` / `playbackScoVolumeMax` | 可为 `-1`；SCO 音量档位/最大值，`-1` = 读取失败/未知。 |
| `playbackPcmPeakLast` | 0..32768；最近一个已接受块的 PCM16 峰值绝对值。 |
| `playbackPcmRmsLast` | 0..32768；最近一个已接受块的 PCM16 RMS。 |
| `playbackPcmClipPermilleLast` | 0..1000；最近一个已接受块的硬削波采样比例（千分比）。 |
| `playbackPcmPeakMax` | 0..32768；本通所有已接受块的最大峰值。 |
| `playbackPcmClipPermilleMax` | 0..1000；本通所有已接受块的最大硬削波比例（千分比）。 |
| `playbackUsageSwitches` | ≥0；本通新建播放轨 usage 相对上一条已建轨发生变化的次数（建轨成功才计）。 |
| `playbackExpectedUsage` | 0..2；本通期望的下一条轨 usage：`0` 未知、`1` media、`2` voice。 |
| `playbackHeadsetExpectedUsage` | 0..2；耳机 A/B 实验下的期望 usage：`1` = MEDIA（变体 A）、`2` = VOICE_COMMUNICATION（变体 B）。 |
| `playbackUsageBuiltMask` | 0..3；本通曾成功建过的 usage 位图：bit0(1)=MEDIA、bit1(2)=VOICE_COMMUNICATION。 |
| `playbackHeadsetExperiment` | 0..1；持久化实验值：`0` = 变体 A、`1` = 变体 B。 |
| `playbackHeadsetExperimentStatus` | 0..3；状态位图：bit0(1)=读取失败已回退 A，bit1(2)=最近一次 `commit()` 写失败；`0` = 正常。 |
| `playbackUsageOutputMismatchCount` | ≥0；本通至少一次真实输出采样与轨 usage 分类矛盾的**成功轨数**（每轨最多计一次）。 |
| `playbackUsageOutputMismatchUsage` | 0..2；最近一次不一致轨的 usage：`0` 尚未出现、`1` media、`2` voice。 |
| `playbackUsageOutputMismatchOutputType` | 可为 `-1`；最近一次不一致时的真实 `AudioDeviceInfo.TYPE_*`，`-1` = 尚未出现。 |

#### `capture` 字符串、布尔与枚举字段

| 字段 | 类型/取值 |
| --- | --- |
| `phase` | string，≤32 字符（如 `IDLE`/`LIVE`/`STOPPED`）。 |
| `active` | boolean。 |
| `overrunSuspected` | 非负安全整数；Host 兼容旧客户端的 boolean 形式。 |
| `mutedWhileCapturing` | boolean；最近一次成功 `AudioRecord` 读取时上行闸门是否为静音（为 true 时采集仍在运行）。 |
| `lastRebuildReason` | 可打印 ASCII `0x20..0x7E`，长度 ≤96；最近一次采集重建原因摘要（如 `route src=6/16000->src=7/16000`、`read-error(-6) ...`、`read-zero-stall ...`），无重建为空串 `""`。 |
| `micNotice` | 可打印 ASCII ≤96；空串或路由提示代码（如 `bt-sco-route-failed` / `bt-permission-missing` / `saved-device-unavailable`），绝不含设备名。 |
| `routeFailReason` | 可打印 ASCII ≤96；当前蓝牙路由失败标记，形如 `<reason>-<attempt>-of-<max>` 或 `<reason>-<attempt>-exhausted`（如 `sco-timeout-1-of-3`、`sco-error-1-of-3`、`sco-dropped-3-exhausted`、`sco-start-failed-1-of-3`）；无失败/SCO 恢复 ready 后为空串。 |
| `lastRouteFailure` | 可打印 ASCII ≤96；本通最近一次蓝牙路由失败标记（格式同上；`sco-timeout-1-of-3` / `sco-timeout-3-exhausted` 等）。与 `routeFailReason` 不同，SCO ready 成功后仍保留，新通话 attach 时清零。 |
| `appVersion` | 可打印 ASCII ≤96；应用版本名（如 `0.0.1`），读不到为空串。 |
| `routeEv0`, `routeEv1`, `routeEv2`, `routeEv3`, `routeEv4`, `routeEv5`, `routeEv6`, `routeEv7`, `routeEv8`, `routeEv9`, `routeEv10`, `routeEv11`, `routeEv12`, `routeEv13`, `routeEv14`, `routeEv15` | 16 个字符串键（旧→新，空槽 `""`），可打印 ASCII ≤96；每条路由事件编码 `at=<epochMs>\|a=<action>\|m=<modeBefore>/<modeAfter>\|s=<spkBefore>/<spkAfter>\|c=<commBefore>/<commAfter>\|o=<realTrackRoutedTypeBefore>/<realTrackRoutedTypeAfter>`，只含数值/ASCII 动作码/枚举，不含设备名或音频内容。 |
| `attachBranch` | 枚举：`""`（尚未 attach/未知）、`pending`（蓝牙为候选或 SCO 正在连接，尚未 ready）、`connected`（SCO/通信路由已实际建立：本次尝试收到 SCO `CONNECTED` 广播或 AudioRecord 路由匹配目标）、`builtin`、`other`、`none`。 |
| `playbackGateReason` | 枚举：`""`（未发生等待，非蓝牙或蓝牙路由已生效）、`bt-route-pending`（等待蓝牙路由）、`bt-route-settling`（已就绪、等待约 250 ms 稳定窗口）、`bt-retry-wait`（首次尝试失败后有界重试预算未耗尽、冷却重试中，临时回退非蓝牙但门控继续等待）、`bt-route-ready`（就绪证据保持稳定窗口后放行）、`bt-output-routed`（真实播放轨输出路由为蓝牙设备后放行）、`bt-route-fallback`（目标回退到非蓝牙且无蓝牙重试预算后放行）、`timeout`（约 2 s 有界等待超时后兜底放行）。 |

> 单位与哨兵汇总：数值字段一律为安全整数；`-1` 只允许出现在上文明确标注「可为 `-1`」的字段（`overrunCount`、`startToFirstFrameMs`、`lastRebuildGapMs`、`routedDeviceType`、`routedDeviceId`、`audioMode`、`aecSessionId`、`scoBandwidth`、`btCandidateAtAttach`、`speakerphoneOn`、`isBluetoothScoOn`、`commDeviceType`、`outputRoutedDeviceType`、`outputRoutedDeviceId`、`playbackVoiceCallVolume`、`playbackVoiceCallVolumeMax`、`playbackMusicVolume`、`playbackMusicVolumeMax`、`playbackScoVolume`、`playbackScoVolumeMax`、`playbackTrackGainPermille`、`playbackPcmGainPermille`、`playbackGainCapPermille`、`playbackUsageOutputMismatchOutputType`）以及 `uplink.lastSeq`/`uplink.allocatedSeq`。其余数值字段为负数即非法，只丢该字段。可打印 ASCII 字符串必须是 `^[\x20-\x7E]*$` 且长度 ≤96；`phase` ≤32；`attachBranch`/`playbackGateReason` 只接受上述枚举。缺键合法（旧客户端），不补默认值。

- **消费端区分证据**：`clientDiagnostics.capture.overrun* / rebuild* / chunker*` 与 `uplink.drop* / preroll* / notReady*` 证明"流内静音空洞/客户端侧未发"，`gateway.gaps`、`gateway.host.rejectedByReason`、诊断文件 `host.uplink.dropped` 与 `host.connection.shed*` 证明"到网关后/连接层丢失或主干拒绝"，两段对照即可区分两类截断。
