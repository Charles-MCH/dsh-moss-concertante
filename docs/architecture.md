# 架构与数据流

本文说明 `dsh-moss-concertante`（MOSS 协奏）的运行时结构：DSH Host 插件如何管理唯一的 MOSS 协奏通话，任务如何经 client delegation 进入目标会话，桌面浮层与 Android 客户端如何经自建网关接入，以及数据如何落盘。内容以当前源码（`src/`、`client/`、`android/`）为准；线级契约见 [client-protocol.md](./client-protocol.md)，面向用户的功能说明见 [DETAIL.md](./DETAIL.md)。

> 名称说明：本文的 **Host 插件**指在 DSH 进程内运行的 Cordis 插件（`src/`，同时提供 owner-only 的 RPC 控制面）；**远程网关**指插件启动的 `node:http` + `ws` 服务器（`src/gateway/`）；**客户端**指桌面浮层（在 DSH Web UI 内）与原生 Android 应用。

## 1. 总览

```text
┌──────────────────────────── DSH 进程（Cordis Host） ─────────────────────────────┐
│                                                                                  │
│  client（DSH Web UI）                                                        │
│  ├─ shell.overlay 浮层 / settings.section 设置页                               │
│  ├─ connection.rpc  ──(owner-only)──► ControlPlane（/moss-concertante）──┐     │
│  └─ 本机音频（AudioWorklet/AudioContext）                                │       │
│         │ audio.ticket（RPC）→ ws 回环 /audio（ticket 认证）             │       │
│         ▼                                                               ▼       │
│  RemoteGateway（node:http + ws）◄──────────── GatewayHostPort ───── GlobalVoiceManager
│  ├─ 127.0.0.1:<port>（必听）                                            │       │
│  └─ <Tailscale IP>:<port>（可选，独立 server）                          │       │
│         ▲ ws /audio（Bearer 设备令牌）+ HTTP                           │       │
│         │                                                               │       │
│  Android 客户端（Kotlin/Compose）                                        │       │
│                                                                         │       │
│   GlobalVoiceManager 装配：                                              │       │
│   ├─ JsonStore（~/.dsh/moss-concertante/，原子写 + 进程锁）               │       │
│   ├─ MossConnection ── wss ──────────────────────────────► MOSS-Live 服务 │       │
│   ├─ DelegationStateManager + Outbox ──► TaskExecutor ──► 目标 DSH 会话   │       │
│   ├─ InteractionBridge（user-questions / approval waterfall）            │       │
│   ├─ Summarizer（旧回执摘要）、TimelineReceipts（可选自动回执）           │       │
│   └─ 凭据工具：concertante_backend_get_credential / concertante_backend_request_credential            │       │
│                                                                         │       │
│  DSH services：sessionController、workspaceRegistry、sessionQuery、      │       │
│  credentials、llm、agentDefaultModel、tools、agents、connection、         │       │
│  sessionProjections                                                      │       │
└──────────────────────────────────────────────────────────────────────────┘
```

- 一个 DSH Host 同时只有**一个** `GlobalVoiceManager`、一个 `MossConnection` 和一个全局限定通话（状态 `idle/connecting/attached/paused/reconnecting/offline/error`）。重复 `startCall()` 幂等，不会另开第二个 MOSS 会话。
- **Host 插件**通过 DSH 的 `ctx.connection.rpc` 通道 `/moss-concertante` 为同一台机器上的 DSH Web UI 提供服务；每个端点都要求 owner 身份。桌面状态、设置、会话选择与交互应答都走这条既有 DSH 认证通道，不经过自建网关的令牌体系。
- **远程网关**只接受插件令牌（设备令牌/一次性 audio ticket），与 DSH 登录态无关；它通过 `GatewayHostPort` 调用管理器，不直接连接 MOSS，也不直接读写 MOSS 凭据。
- **MOSS 上游**：`src/moss/connection.ts` 用 `ws` 自管一条 WSS 连接并实现 MOSS-Live 实时协议（`attach_session`、`session.update`、`media.configure`、`media.output.configure`、`response.*`、`session.delegation.*`、`session.commentary.append` 等）。`@mossai/mosslive` 0.2.0 是 `package.json` 声明的官方 SDK 依赖；`scripts/probe/` 使用其 `connectLive`/`attachDelegation` 做协议探针。令牌只走 MOSS 上游的 `Authorization: Bearer` 头。
- 只读语音状态流：`src/voice-activity.ts` 从 Manager 既有信号（`onStateChange`/`onAudioOut`/`onRunAudioEnd` 与白名单帧漏斗）派生 `phase` 与正交标志，不持有 PCM/文本/参数；经进程内 Cordis service `mossConcertanteVoice` 与 owner-only SSE `GET /api/moss-concertante/events` 只读发布，远程网关另由 `src/gateway/events.ts` 提供设备 Bearer 鉴权的只读 `GET /events`；完整契约见 [voice-status.md](./voice-status.md)。
- 语音直供工具与通知入口：`src/direct-tools/` 在用户于设置页勾选后，把少量 DSH/MCP 工具经专用 Agent（guard 白名单）与独立执行器提供给 MOSS 直接调用（默认关闭）；`src/announce/` 提供入站 DSH 工具 `concertante_backend_announce`，让白名单会话的 Agent 让 MOSS 口播一条消息；使用者文档见 [direct-tools.md](./direct-tools.md)。

## 2. 组件与源码索引

| 组件 | 关键文件 | 职责 |
| --- | --- | --- |
| 插件入口 | [`src/index.ts`](../src/index.ts) | Cordis `apply(ctx, config)`：构造管理器、启动网关、注册 owner-only RPC 通道、用 `ctx.effect` 统一释放；不读取 `.env`，仅提示到设置页配置 `MOSS_LIVE_API_KEY`。 |
| 全局管理器 | [`src/manager.ts`](../src/manager.ts) | 通话生命周期（`startCall`/`stopCall`）、设置与凭据对接、MOSS 会话配置与事件翻译、字幕规范化、交互桥/委派/执行器/摘要器/Timeline 的装配、`GatewayHostPort` 实现、诊断复位与落盘、owner RPC 的 `handleRpc`。 |
| MOSS 上游连接 | [`src/moss/connection.ts`](../src/moss/connection.ts) | 单条受管 WSS：认证/握手、配置、音频收发与预滚/背压、工具调用往返、委派取消、重连退避、转写/响应事件解码、连接层诊断。 |
| 委派状态机 + Outbox | [`src/delegation/manager.ts`](../src/delegation/manager.ts) | 把 `session.delegation.created` 转为 `TaskRecord`（绑定当前目标会话快照）；全局串行执行队列；进度/最终回执先写 Outbox 再 `sendAppend`；ack 清理、重连重放、`needs-summary` 触发、取消传播、恢复持久任务。 |
| 目标会话执行器 | [`src/executor/task-executor.ts`](../src/executor/task-executor.ts)、[`turn-tracker.ts`](../src/executor/turn-tracker.ts) | 在目标会话主代理上下文里发起/等待一个 turn，按事件归属判定结果；处理 `waiting_user`、取消、外源输入降级与 `attributionWarning`；对绑定 turn 动态暴露 `concertante_backend_report_progress`。 |
| 交互桥 | [`src/interaction.ts`](../src/interaction.ts) | 以 `{prepend:true}` 注册 `user-questions/request` 与 `approval/request` waterfall；只在通话进行且请求来自当前目标会话时接管，PC/手机/MOSS 口述竞速；意图审批固定语义；凭据提醒与展示上限；用请求的 `AbortSignal` 触发 PC 原生取消路径。 |
| 凭据工具 | [`src/credentials/tools.ts`](../src/credentials/tools.ts) | 两个全局注册工具：`concertante_backend_get_credential({ref})`（仅该 ref 的 `allowBackendModelRead=true` 且非保留 ref 时返回明文）与 `concertante_backend_request_credential({ref, reason})`（记录提醒并经网关广播）。执行时校验开关、调用者与保留 ref。 |
| 会话/白名单 | [`src/sessions/whitelist.ts`](../src/sessions/whitelist.ts)、[`src/sessions/tools.ts`](../src/sessions/tools.ts)、[`src/sessions/ports.ts`](../src/sessions/ports.ts) | 白名单校验与目标会话可见性；前台语音工具（会话列表/选择/新建、任务、待取回执、回答提问）；DSH 会话/工作区/工具注册端口。 |
| 摘要器与 Timeline | [`src/summarizer.ts`](../src/summarizer.ts)、[`src/timeline.ts`](../src/timeline.ts) | 旧回执（无法再实时 append 的委派）生成极简摘要；仅在 Timeline 投影可用且开关开启时产生自动回执。 |
| 持久化 | [`src/store.ts`](../src/store.ts) | JSON 原子写、目录级进程锁、滚动上限、损坏恢复、令牌（哈希）、转写 JSONL、诊断文件、Outbox、摘要与设置。 |
| RPC 控制面 | [`src/rpc.ts`](../src/rpc.ts) | 解析 `/moss-concertante` 端点；owner 校验；设置/凭据/令牌/配对二维码/网关候选/语音列表/校验/试听/交互应答/通话控制；`state` 附带 `recentTranscript`。 |
| 音频票与网关运行时 | [`src/gateway/audio-tickets.ts`](../src/gateway/audio-tickets.ts)、[`runtime.ts`](../src/gateway/runtime.ts)、[`auto-token.ts`](../src/gateway/auto-token.ts)、[`pairing.ts`](../src/gateway/pairing.ts)、[`tailscale.ts`](../src/gateway/tailscale.ts) | 进程内一次性回环 audio ticket；网关绑定状态与一次性自动令牌明文；配对内容与校验；Tailscale 地址候选探测。 |
| 远程网关 | [`src/gateway/server.ts`](../src/gateway/server.ts)、[`ports.ts`](../src/gateway/ports.ts) | 回环/可选 Tailscale 双监听、HTTP 端点、`/audio` WS、令牌校验与吊销事件、配对兑换、握手快照、每连接静音、上行仲裁、下行音频队列与背压、`client-diagnostics` 白名单校验与转发、诊断计数。 |
| 桌面客户端 | [`client/index.ts`](../client/index.ts)、[`overlay.ts`](../client/overlay.ts)、[`settings.ts`](../client/settings.ts)、[`audio.ts`](../client/audio.ts)、[`store.ts`](../client/store.ts)、[`api.ts`](../client/api.ts)、[`pairing.ts`](../client/pairing.ts)、[`qrcode.ts`](../client/qrcode.ts) | 注册 `shell.overlay` 浮层与 `settings.section` 设置页；通过 `connection.rpc` 取状态/设置/交互/凭据/令牌；本机音频（AudioWorklet 上行、AudioContext 下行、audio ticket）；纯 JS 二维码渲染。 |
| Android 客户端 | [`android/`](../android/)、[`android/README.md`](../android/README.md) | Kotlin + Compose 原生实现：配对兑换、WS/HTTP、采集/播放、音频焦点、蓝牙路由/首播门控、回执、诊断、前台服务。 |

## 3. 数据流

### 3.1 桌面控制面

1. 浏览器中的 `client/` 由 `client/index.ts` 注册 `shell.overlay`（浮层组件）与 `settings.section`（设置分区），通过 `createApi(ctx.connection.rpc)` 调用通道 `/moss-concertante`。
2. `ControlPlane`（`src/rpc.ts`）只接受 owner peer；每个请求按 `ControlEndpoint` 分派到 `GlobalVoiceManager`。`state` 返回调用方所见状态、任务、交互、`recentTranscript` 等；设置、白名单、凭据、令牌、网关候选都由它代理。
3. 浮层按需轮询 `state`，并订阅自身 store 的变化；状态/任务/审批卡片/字幕都来自 RPC，不走自建网关。
4. 本机音频是唯一例外：浮层在用户开启本机音频时调用 owner-only RPC `audio.ticket` 取一次性 ticket（默认 60 s、仅回环、仅内存），再以 `Sec-WebSocket-Protocol: moss-concertante.v1, ticket.<ticket>`（或 `?ticket=`）连接环回 `/audio`。长期设备令牌不进入浏览器页面；该连接不绑定可吊销令牌。上行 PCM 经 AudioWorklet 重采样到 16 kHz 单声道 PCM16 后组帧；下行经 `AudioContext` 按每帧 `sampleRate` 排队播放。

### 3.2 远程网关与 Android 客户端

1. 插件入口在启动时读取设置，先确保首启存在令牌记录（首次启动或从关闭切到开启 Tailscale 且无有效令牌时自动铸一枚备注 `auto` 的设备令牌，明文只交给首次 `gateway.candidates` 调用方），再构造 `RemoteGateway({tokens: store, host: manager, ...})` 并 `start()`。
2. 网关**总是**绑定 `127.0.0.1:<port>`；`tailscaleEnabled=true` 时再绑定 `tailscaleAddress:<port>`。绑定失败时降级为仅回环，并把实际状态写入运行时；不进行通配监听。
3. Android 客户端只使用设备令牌：`POST /pairing/redeem` 把一次性配对令牌换成长期设备令牌（仅存哈希），之后 `/audio` WS 用 `Authorization: Bearer <设备令牌>`，HTTP 用同一 Bearer。每个请求重新 `verifyToken`；吊销事件即时以 `4401` 关闭绑定连接。
4. `/audio` 握手成功后，网关按序发送 `state`、最近 ≤50 条 `transcript`、pending `interaction`、pending `credential-request`，之后进入实时广播。Android 首次 `onOpen` 会用同一设备令牌调用 `POST /control/call.start`，只有 Host 返回 live 状态后才启动本地采集/播放。
5. **上行**：Android 采集 16 kHz PCM16、640 B 帧 → WS `audio{seq,data}` → 网关校验（seq/base64/长度）→ 每连接静音/全局静音层/多端音源仲裁 → `host.sendAudioUp(pcm)` → 管理器/`MossConnection.sendAudioFrame` → MOSS 上游；连接层有预滚、背压 shed 与重连重放。
6. **下行**：MOSS 音频事件 → `MossConnection` → `manager.onAudioOut`（或独立的 run 终态钩子）→ 网关每连接有界队列（时间/字节预算、`audioBackpressureBytes` 4 MiB 高水位、最多 64 块/32 个 `audioEnd`/512 KiB 队列）→ WS `audio`/`audioEnd` → Android `PlaybackEngine` 播放并按真实播放头回 `played`/`playedRun`/`interrupt` → 网关 `host.onPlaybackEvent` → 管理器 → `MossConnection` 上报 MOSS `playback.chunk.completed`/`playback.completed` 或打断。
7. **状态/字幕/交互**：管理器状态变化（含 `callEpoch`/`callId`/`recoverable`）经 `onStateChange` 推给网关，网关为每条连接构造带 `connectionId`、`muted`、`explicitMuted`、`globalMuted`、`uplink` 的 `state` 帧并广播；字幕经 `onTranscript` 进入网关内存环形缓冲并广播；交互经 `onInteractionNew`/`onInteractionResolved` 推给网关；凭据提醒经 `concertante_backend_request_credential` → 网关广播。
8. **诊断**：Android 每 2 s 及结束前发 `client-diagnostics`；网关按白名单逐字段校验、丢弃非法字段后转给 `host.reportClientDiagnostics`，管理器节流合并写入 `diagnostics/<callId>.json` 的 `clientDiagnostics`；网关自身的上行/连接诊断经 `reportGatewayUplinkDiagnostics` 写入 `gateway` 段。诊断不含音频、转写文本、令牌或凭据。

### 3.3 通话生命周期

```text
idle
  │ startCall()（RPC / HTTP /control/call.start；幂等，按通话生命周期队列串行）
  ▼
connecting ── 首次连接/配置失败 ──────────────► error（终态，可由用户重试 start）
  │ attach_session + session.update + media.configure 成功
  ▼
attached ── 服务端待机（wake_policy）──► paused ── 服务端恢复 ──► attached
  │ 上游断线 / 重连中 / 重连后重新配置退避                 │
  ▼                                                       ▼
reconnecting（recoverable=true，可恢复）── 恢复 ──► attached
  │ 上游离线/不可达
  ▼
offline（终态）        stopCall() / 显式挂断 / teardown → idle
```

- `startCall()`（`src/manager.ts`）：读取最新设置 → 从 DSH 凭据服务解析 `MOSS_LIVE_API_KEY` → 构造 `MossConnection` 并连接（优先续接上次 MOSS `sessionId`）→ 下发 `attach_session`/`session.update`/`media.configure`/`media.output.configure` 等配置（含人设、规则、场景、语言、工具、音色与输出参数）→ 注册前台工具路由 → 进入 live。`connecting` 期间并发调用返回同一结果；live 期间再次调用直接返回当前快照。
- **状态与代际**：每次全新 `startCall` 令 `callEpoch` +1；`call.start`/`call.stop`/`state` 都携带代际；`stopCall({expectedEpoch})` 只在代际匹配时结束当前通话，防止迟到的旧挂断误杀新通话。`connecting` 表示新通话开始，网关据此复位上行诊断与字幕缓冲。
- `stopCall()`：按生命周期队列串行；优雅发送 `session.close` 并 teardown；本地委派任务**继续执行**，未确认的回执留在 Outbox，旧会话边界后由摘要器处理；结束通话记录；状态回到 `idle`。任何一端显式挂断都结束共享通话；进程被杀/网络故障的本地清理不发送 Host 停止请求（由客户端实现，见 [android/README.md](../android/README.md)）。
- **重连**：`MossConnection` 对上游 WS 使用退避重连（协议层 ping/pong 维持存活；重连后优先复用原 MOSS 会话并重新下发配置）；管理器把重连后的配置失败视为可恢复状态（`reconnecting` + `recoverable:true`），不进入 `error`。客户端侧 WS 重连由网关独立处理，不改变 Host 通话。
- **teardown**：清理 MOSS 连接/委派未完成项、停止音频/播放、关闭通话记录并落最终诊断快照；只清理仍属于该代际的状态。

### 3.4 Client delegation 任务派发与回执

1. **入站委派**：MOSS 服务端（模型原生委派）向 Host 下发 `session.delegation.created`；`DelegationStateManager` 将其绑定到当前目标的快照（没有目标/不在白名单 → 记录失败终态，不执行）。
2. **任务队列**：委派进入全局串行等待队列（上限内的等待任务；超出直接以失败终态回执）；每个任务生成 `TaskRecord`（`taskId`、`delegationId`、`targetSessionId`/标题、`objective`、状态 `queued → running → waiting_user/waiting_credential → completed/failed/cancelled/ambiguous`、进度、结果/不确定原因）。
3. **执行**：`TaskExecutor` 通过 `sessionController` 在目标会话的主代理上下文提交用户消息并等待该 turn；通过 `TurnTracker` 观察事件归属（按 turn/消息 id），不借用其它 turn 的文本；`waiting_user` 时联动交互桥；取消经 `delegation-cancelled`/signal 传播；异常或外源输入只会降级为 `completed + attributionWarning` 或带不确定原因的结果。
4. **进度上报**：仅在任务执行期间对绑定的 Agent turn 动态可见 `concertante_backend_report_progress`（其余时间回收）；工具回调由 Host 做 agent/turn 归属硬鉴权，给内容加来源前缀并截断到上限；结果以最终 commentary append 发送。
5. **Outbox 与 append**：进度/最终（`thinking`/`commentary`/`final`）回执**先**写入 `outbox.json`（含 `eventId`、`delegationId`、内容、状态），再调用 `connection.sendAppend`（MOSS `session.commentary.append`/`session.thinking.append`）；内容按 2000 Unicode 码点截断，空内容不发送；`append-acked` 移除帧；`content_too_long` 截断重试一次；`delegation_terminal`/`unknown_delegation_id` 丢弃该委派未送达帧。
6. **断线与会话边界**：同一 MOSS 会话重连（`reconnected {sameSession:true}`）按 `createdAt` 升序用原 `eventId` 重放未确认帧；`sameSession:false`/会话改变时不重放旧委派帧，保留为待取回执并触发 `needs-summary`；摘要器（可选择 provider/model，需云端同意）生成极简摘要存入 `summaries.json`。新会话中 MOSS 通过只读前台工具 `concertante_voice_pending_receipts` 取回摘要，语音前台再用 `session.commentary.append` 播报。
7. **工具面**：前台工具固定为 8 个（`concertante_voice_sessions`、`concertante_voice_session_select`、`concertante_voice_session_create`、`concertante_voice_tasks`、`concertante_voice_pending_receipts`、`concertante_voice_answer_question`、`concertante_voice_task_cancel`、`concertante_voice_task_update`）；MOSS 公开协议不支持客户端主动创建委派，Host 只能接收 `session.delegation.created` 并执行，不能伪造入站委派帧。

### 3.5 交互、审批与凭据

- **交互桥接管条件**：存在活动语音通话，且请求来自当前语音目标会话（白名单内）。其它请求纯直通 `next()`，不影响 DSH 原生 UI。
- **普通提问**：Host 口播原始问题/选项（`forwardedToMoss:true`）；PC、手机（通过网关 `InteractionRequest` + `POST /interactions/:id/answer`）与 MOSS 口述（经 `concertante_voice_answer_question` 工具）都可作答；最先被 Host 接受的生效，其余端通过 `interactionResolved` 关闭；迟到/重复应答得到 `409`。
- **审批**：`approval/request` 与携带 `intent.kind==='approval'|'plan-review'` 的提问统一按审批类处理：MOSS 不可代答；手机/PC 只能发固定决定（`allowed-once`/`rejected`，意图审批可带 `remember:true` 或固定 `decision`），Host 映射回原始标签；含"Always allow"的普通选项答案一律拒绝。批准必须由人明确点击。
- **双端竞速与 PC 卡片关闭**：交互桥在 `next()` 前把下游 `request.signal` 换成自管分支信号；手机/MOSS 先答时 abort 该分支，通过 DSH 既有 cancel 帧链路关闭 PC 原生卡片（依赖可写的 `signal`，冻结对象时降级跳过）。PC 先答时手机轮询不到该交互、已打开的卡片收到 resolved 后关闭。
- **凭据**：`MOSS_LIVE_API_KEY` 只从 DSH 凭据服务读取并在 MOSS 上游 `Authorization` 头使用；设置页 `credentials.set` 写入，读取不回显。用户凭据保存在 DSH 凭据服务，`credentials.<ref>.allowBackendModelRead` 默认关闭。模型可调用两个受控工具：`concertante_backend_get_credential` 仅在开关开启、ref 合法且非保留 ref 时返回明文；`concertante_backend_request_credential` 只记录提醒（ref + 清洗后的 reason）并经网关广播 `credential-request`，不返回明文；提醒在保存/开启可读/删除/忽略/过期时以 `credentialRequestResolved` 清除。凭据明文不进入 MOSS、语音、转写、字幕、日志。
- **摘要器**：`settings.summarizer` 指定 provider/model 或跟随 `ctx.agentDefaultModel`；调用前必须 `summarizerCloudConsent` 显式同意（设置页保存）。仅当 DSH provider 元数据显式标记为 on-device 时可豁免；当前 DSH 无此字段，因此所有模型都要同意。未同意或失败时用固定模板降级；调用经 `ctx.llm` 一次性完成，不创建隐藏会话。

## 4. 存储目录与原子写

数据目录：`~/.dsh/moss-concertante/`（`JsonStore` 默认 `os.homedir()/.dsh/moss-concertante`；插件配置可通过 `dataDir` 覆盖）。

| 文件/目录 | 内容 | 上限/说明 |
| --- | --- | --- |
| `settings.json` | `PluginSettings`：白名单、`VoiceProfile`、网关配置、摘要器、Timeline 回执、凭据可读开关。 | 原子写。 |
| `tasks.json` | `TaskRecord[]`：目标、委派 id、状态、进度、结果/不确定原因、归属警告。 | 滚动上限 500 条。 |
| `outbox.json` | 未确认的 `OutboxFrame[]`（`thinking`/`commentary`/`final`）。 | 上限 2000 条；未确认超过 30 天标记过期。 |
| `calls.json` | `CallRecord[]`：`callId`、起止时间、目标会话、任务、转写路径；不内联诊断。 | 上限 200 条；淘汰时清理对应转写与诊断文件。 |
| `tokens.json` | 网关令牌记录：`id`、`tokenHash`（sha256）、`label`、`createdAt`、`kind`、可选 `expiresAt`/`revokedAt`/`consumedAt`。 | **不存明文**；配对兑换在同一原子写里完成。 |
| `summaries.json` | 旧回执摘要记录。 | 上限 200 条。 |
| `transcripts/<callId>.jsonl` | 每通通话的转写行（只追加；用户 turn 的 `done`/`revised` 带 `turn`/`revision`；读时按 `(role,turn)` 折叠，高 revision 胜出）。 | 草稿不落盘；随通话淘汰清理。 |
| `diagnostics/<callId>.json` | `{schema:'moss-concertante/call-diagnostics/v1', generatedAt, callId, host:{counters,uplink,moss,connection}, gateway, clientDiagnostics}`。 | 约 1 s 节流写入；teardown 写最终快照；不内联在 `calls.json`。 |

**原子写与并发**：

- 每次写入先写同目录唯一临时文件 `<file>.<pid>.<random>.tmp`，`fsync` 后 `rename` 覆盖目标；失败时清理临时文件。
- 同一 `dataDir` 上的所有操作进入一个串行 promise 队列；跨进程用位于 OS 临时目录的目录级锁文件（按规范化 `dataDir` 哈希命名，默认等待 2000 ms）避免两个进程互相截断滚动集合。
- 读取损坏/不可解析的 JSON 不回抛：坏文件移到 `<file>.corrupt-<timestamp>`，返回该集合默认值。参数非法时写入才抛错。
- 所有时间戳为 epoch 毫秒。
- 网关令牌只保存哈希；`tokens.list` 默认不返回已吊销/过期/已消费配对记录，`includeRevoked:true` 可见全部。
- 用户凭据不落这些文件；它们只在 DSH 凭据服务中，插件只保存 `allowBackendModelRead` 开关与待处理提醒。

## 5. 安全边界

1. **身份与入口分离**：`/moss-concertante` RPC 通道由 DSH owner 身份保护；远程网关只认插件令牌。两者都不共享 Cookie/DSH 登录态。
2. **网络边界**：网关只绑回环，Tailscale 地址需显式配置；源白名单是认证前的粗粒度加固（比较规范化 `remoteAddress`，非空时回环也要匹配）；不做通配监听。
3. **令牌**：`mlg_` + 32 字节随机数；Host 仅存 sha256；设备令牌可即时吊销（WS `4401`），配对令牌一次性、默认 15 分钟并主动吊销；设备令牌不能用于兑换、配对令牌不能访问其他端点或 WS；桌面本地音频使用仅回环的一次性 audio ticket。
4. **凭据**：`MOSS_LIVE_API_KEY` 保留 ref 永不可被模型读取；用户凭据默认后端不可读，开启需高风险确认；凭据明文绝不进入 MOSS/语音/转写/字幕/日志/WS 下行；`POST /credentials` 错误消息会脱敏本次值。
5. **授权**：审批必须由人明确点选；意图审批只能提交固定原子决定；MOSS 输出、播放回执、字幕、HTTP 应答形状校验都不能替代用户批准。
6. **最小化与同意**：`instructions` 只含回答规则/风格/操作规则；摘要器所有 provider 都需云同意；未同意用固定模板；诊断仅计数/状态/ASCII 枚举。
7. **插件数据**：Android 侧设备令牌在 Keystore 保护的 `EncryptedSharedPreferences`（`moss_concertante_secure`）中，备份/迁移排除；无明文回退（不可用时仅内存并警告）；日志不记录令牌/凭据/音频/转写。

## 6. 关键目录索引

| 路径 | 说明 |
| --- | --- |
| [`src/`](../src/) | Host 插件（TypeScript）。入口 `index.ts`；生命周期与装配 `manager.ts`；上游 `moss/`；委派 `delegation/`；执行 `executor/`；交互 `interaction.ts`；凭据工具 `credentials/`；白名单与会话工具 `sessions/`；网关 `gateway/`；RPC `rpc.ts`；存储 `store.ts`；摘要/Timeline `summarizer.ts`/`timeline.ts`。 |
| [`client/`](../client/) | 桌面浮层、设置页、本机音频、二维码、RPC 封装、i18n 绑定；`__tests__/` 为客户端单测。 |
| [`android/`](../android/) | 原生 Android 客户端工程与说明（[`android/README.md`](../android/README.md)）。 |
| [`test/`](../test/) | Host/网关/委派/客户端逻辑的 `node:test` 测试；`helpers/` 为 mock DSH / mock MOSS 服务。 |
| [`scripts/probe/`](../scripts/probe/) | M0 真实 MOSS 服务探针脚本；输出目录被 gitignore，报告为内部文档、未随仓库发布。 |
| [`docs/`](./) | [`DETAIL.md`](./DETAIL.md)（功能/设置/安全/限制）、[`client-protocol.md`](./client-protocol.md)（协议公开契约）、[`architecture.md`](./architecture.md)（本文）。 |
| [`locale/`](../locale/) | `zh.json` / `en.json` 桌面端文案。 |
| [`cordis.patch.yml`](../cordis.patch.yml) | DSH bundle 的插件条目（`id: moss-concertante`，`name: dsh-moss-concertante`）。 |
| [`package.json`](../package.json) | 版本 `0.0.1`、`engines`、`dsh.bundle.patch`/`dsh.client` 声明、依赖与脚本；`private: true`。 |
| [`icon.svg`](../icon.svg) | 插件图标。 |
| [`LICENSE`](../LICENSE) | MIT（保留两行版权署名）。 |
| [`CHANGELOG.md`](../CHANGELOG.md)、[`SECURITY.md`](../SECURITY.md) | 版本记录与安全报告说明。 |

## 7. 相关文档

- [DETAIL.md](./DETAIL.md)：面向用户的功能、设置页、安全边界与已知限制。
- [client-protocol.md](./client-protocol.md)：网关 HTTP/WS 契约、错误码、背压、重连、`client-diagnostics` 字段表。
- [android/README.md](../android/README.md)：Android 构建、配对兑换、界面、音频焦点/门控/增益与已知限制。
- [README.md](../README.md) / [README.en.md](../README.en.md)：安装/快速开始、能力对比与致谢。
