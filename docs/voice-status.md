# 只读语音状态流（voice status）契约 v1

本文是 MOSS 协奏新增的**只读**语音状态流的权威契约：进程内订阅、本机 owner-only SSE，以及远程网关只读 SSE（`GET /events`）。它**不改变**通话、音频、既有 RPC 端点与网关 `/audio` 的任何行为。

接入方速查（三条入口、状态码、帧格式、保证与最小示例）见 [`voice-status-interfaces.md`](./voice-status-interfaces.md)。

- 纯逻辑与契约类型：[`src/voice-activity.ts`](../src/voice-activity.ts)（`VoiceActivityTracker`、`deriveVoicePhase` 与全部 v1 类型）。
- Host 接入：[`src/manager.ts`](../src/manager.ts) 的只读观察器（不改语音热路径语义）；[`src/index.ts`](../src/index.ts) 的 owner-only SSE 路由与进程内 Cordis 门面。
- SSE 传输：[`src/voice-activity-sse.ts`](../src/voice-activity-sse.ts)（`VoiceActivityStreamSet`）。
- 网关 SSE 传输：[`src/gateway/events.ts`](../src/gateway/events.ts)（`GatewayVoiceEventStreams`），由 `RemoteGateway`（[`src/gateway/server.ts`](../src/gateway/server.ts)）挂到 `GET /events`；帧格式、响应头与队列/心跳常量复用 `voice-activity-sse.ts`。

## 1. 两种传输与一个进程内门面

| 入口 | 适用对象 | 说明 |
| --- | --- | --- |
| Cordis service `mossConcertanteVoice` | 同进程的 Host 插件（如本机桥接插件） | 由插件 fiber 通过 `ctx.provide('mossConcertanteVoice', facade)` 正式提供；声明 `inject: ['mossConcertanteVoice']` 后读取 `ctx.mossConcertanteVoice`。**不要**依赖遗留的非枚举属性 `ctx.mossConcertante`（它不是 Cordis service）。 |
| `GET /api/moss-concertante/events`（SSE） | 本机 DSH Web 页面 / 本机插件 | 通过 `ctx.connection.fetch.register` 注册的 **owner-only** 精确路由；DSH 对非 owner 直接返回 403。 |
| 网关 `GET /events`（SSE） | 经 Tailscale 的手机 / 外部进程 | 插件自建网关上的独立只读端点：设备 Bearer 令牌鉴权（无回环豁免、不接受 audio ticket）、周期重验、吊销即关、每连接有界队列与快照重同步、15 s 心跳。不改变 `/audio`。详见 §4.2。 |

进程内门面形状（只读）：

```ts
interface MossConcertanteVoiceService {
  onVoiceActivity(listener: (event: VoiceActivityEvent) => void): () => void; // 返回取消订阅函数
  getSnapshot(): VoiceActivityEvent;
}
```

`ctx.provide` 是 Cordis 4 受支持的 service 注册方式：归属当前插件 fiber，随 fiber 卸载自动撤销（本仓库的实现另在既有 `ctx.effect` 释放器中显式调用其 disposer）。旧版 DSH 缺少 `ctx.provide` 或 `ctx.connection.fetch.register` 时插件正常加载：门面/路由不注册，只记一条 `debug` 日志。

同进程兄弟插件的典型消费方式（TypeScript 需自行给 Cordis `Context` 增补 `mossConcertanteVoice` 的类型声明，或经 `ctx.get('mossConcertanteVoice')` 读取）：

```ts
export const inject = ['mossConcertanteVoice'];

export function apply(ctx: any) {
  const voice = ctx.mossConcertanteVoice as MossConcertanteVoiceService;
  const off = voice.onVoiceActivity((event) => {
    // event.phase / event.delta / ... 按本契约消费；不要在这里做阻塞操作
  });
  ctx.effect(() => off); // 插件卸载时退订
  const current = voice.getSnapshot(); // 权威当前状态
  void current;
}
```

## 2. 事件契约 v1

```ts
export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'connecting' | 'reconnecting' | 'error';

export interface VoiceActivityEvent {
  v: 1;
  seq: number;              // 单调递增（Manager 实例内，永不随通话重置；SSE 的 id）
  at: number;               // epoch ms（manager.now()）
  type: 'snapshot' | 'delta';
  phase: VoicePhase;
  prevPhase: VoicePhase | null;   // delta 且 phase 变化时有值，否则 null
  reason: string;           // 机器码，见下
  since: number;            // 当前 phase 起始时间
  callState: 'idle' | 'connecting' | 'attached' | 'paused' | 'reconnecting' | 'offline' | 'error';
  callEpoch: number;
  callId: string | null;
  recoverable: boolean;     // Manager 的可恢复状态（stateRecoverable）
  standby: boolean;         // callState === 'paused'
  muted: boolean;           // Manager 全局静音层（不含每连接显式静音）
  listening: boolean; thinking: boolean; speaking: boolean;
  toolActive: number;       // 进行中的前台工具调用数（不含名称/参数）
  pending: { interactions: number; approvals: number; questions: number; credentials: number };
  run: null | { runId: string; runIdSource: 'moss' | 'local'; turnId: string | null; kind: 'speech' | 'backchannel' | 'unknown'; audio: 'pending' | 'streaming' | 'scopeEnded' | 'ended' };
  playback: null | { runId: string; state: 'host-sent' | 'played-run' | 'interrupted' | 'auto-completed'; at: number };
  lastError: null | { code: string };   // 只有 code，永不含 message
  delta: null | VoiceActivityDelta;     // snapshot 时为 null
}

export type VoiceActivityDelta =
  | { event: 'input.speech.started' } | { event: 'input.speech.stopped' }
  | { event: 'input.completed'; outcome: string | null; runId: string | null }
  | { event: 'response.created'; kind: 'speech' | 'backchannel' | 'unknown'; runId: string; runIdSource: 'moss' | 'local'; turnId: string | null }
  | { event: 'audio.started'; runId: string; turnId: string | null }
  | { event: 'audio.scopeEnd'; runId: string }
  | { event: 'run.end'; runId: string; reason: 'ended' | 'done' | 'interrupted' | 'audio-stop' | 'barge-in' | 'hangup' | 'reconnect' }
  | { event: 'barge-in'; source: 'local' | 'moss'; runId: string | null }
  | { event: 'playback'; runId: string; state: 'host-sent' | 'played-run' | 'interrupted' | 'auto-completed' }
  | { event: 'tool'; active: number }
  | { event: 'interaction'; pending: { interactions: number; approvals: number; questions: number; credentials: number } }
  | { event: 'mute'; muted: boolean }
  | { event: 'state'; callState: string; callEpoch: number; callId: string | null; recoverable: boolean }
  | { event: 'error'; code: string; recoverable: boolean };
```

`reason` 的取值就是 delta 的机器码：`input.speech.started` / `input.speech.stopped` / `input.completed` / `response.created` / `audio.started` / `audio.scopeEnd` / `run.end` / `barge-in` / `playback` / `tool` / `interaction` / `mute` / `state` / `error` / `snapshot`（仅快照）。看门狗、`offline` 合并窗口提交等**没有对应上游帧**的内部重算发 `{ event: 'state', ... }`（`reason: 'state'`）。

### 2.1 字段语义

- **快照是权威状态**；delta 是"发生了什么"的一次性提示。消费方应以快照字段为准，delta 用于动效/一次性事件。
- `seq`：初始快照为 0；每个成功发布的 delta 恰好 `+1`。`seq` 在 Manager 实例内单调递增，**不随通话/`callEpoch` 重置**。快照携带它所反映状态的最新 `seq`，不自增。
- `at` / `since`：均取自 `manager.now()`。`since` 是当前 `phase` 的起始时刻；只在 phase 变化时更新。初始为 tracker 创建时刻。
- `prevPhase`：仅当该 delta 使 phase 改变时等于旧 phase；否则 `null`。`snapshot` 恒为 `null`。
- `recoverable`：Manager 正处于可恢复的进行中状态（例如重连后重配失败重试，`stateRecoverable`）。可恢复错误不改变 `callState`，只进 `lastError`。
- `standby`：`callState === 'paused'`（服务端待机）。
- `muted`：Manager 全局静音层，**不是**某条 WS 连接的显式静音，也不代表上行被整体封锁。
- `pending`：`approvals + questions = interactions`（与 RPC 可见的待处理交互一致，仅当前目标/活通话）；`credentials` 为待处理凭据提醒数。它只给计数，不含任何 payload/ref/问题文本。
- `run`：当前"最近更新"的**活跃** run；若没有活跃 run 则为最近更新的已结束 run；从未有 run 则为 `null`。`runIdSource`：MOSS 显式 id 为 `'moss'`；本地合成 id（缺省音频 runId 的 `local-run-N`，以及 `response.created` 缺 id 时为该响应预分配的 `local-run-N`）为 `'local'`。预分配只是占位：Manager 解析出真实 run id 时会把同一 turn 尚未兑现的预分配同步给 tracker——真实 run 尚无记录则重命名（保留 kind/turnId），已存在则撤销——因此不会留下永不结算的幽灵 run。`turnId` 是 MOSS 原始 turn 标识（规范化后的字符串），**不是**字幕折叠键，也不与字幕 `turnKey` 混用。
- `run.audio`：`pending`（已创建、尚无已冲刷音频）→ `streaming` →（`response.audio.done`）`scopeEnded` →（同 run 续段）`streaming` → … → `ended`（真终态）。
- `playback`：最新一条 **run 级**播放状态；`at` 为记录时刻。见 §3.6。
- `lastError`：只有错误码。Manager 的 `lastError` 没有 `code` 时归一为 `'unknown'`；**永不**包含 `message`。
- `toolActive`：Manager 中"已派发、输出提交尚未结算"的前台工具调用数（`pendingToolCalls.size`），不含工具名/参数/结果。仅在有前台 function call 时非零（DSH 审批/提问等走 `pending` 计数）。
- `delta`：`snapshot` 为 `null`；`delta` 事件恒非 `null`。

## 3. phase 的定义与派生规则

### 3.1 优先级

```text
error > reconnecting > connecting > listening > speaking > thinking > idle
```

| 条件 | phase |
| --- | --- |
| `callState === 'error'` | `error` |
| `callState === 'reconnecting'` | `reconnecting` |
| `callState === 'connecting'` | `connecting` |
| `listening === true` | `listening` |
| `speaking === true` | `speaking` |
| `thinking === true` | `thinking` |
| 其他（`idle` / `attached` 无标志 / `paused` 待机 / `offline` 无标志） | `idle` |

`offline` **没有独立 phase**：合并窗口提交后若没有其它标志，phase 为 `idle`，真实连接状态看 `callState: 'offline'`。`paused` 只通过 `standby: true` 表达（若暂停期间收到 `input.speech.started`，`listening` 仍可置真，phase 按上表为 `listening`）。`attached` 本身不贡献 phase，只由三个标志决定。

### 3.2 `listening`

- `input.speech.started` → 真（重复的 started 重置 15 s 看门狗）。
- `input.speech.stopped` / `input.completed` / `response.created(kind: 'speech')` / `callState` 离开 `attached` / **15 s 看门狗** → 假。
- `muted` 不影响 `listening`；backchannel 的 `response.created` 不结束 `listening`。
- 15 s 内没有任何"清除 listening"的信号（例如服务端/VAD 直接丢了 `stopped`）时，看门狗置假并发内部 `state` delta。

### 3.3 `thinking`

- 置真：用户说完（`input.speech.stopped` 或 `input.completed`）且当前没有音频在播；`response.created(kind: 'speech')` 且当前没有音频在播；`toolActive > 0`。
- 非 backchannel run 的首个已冲刷音频块 → 转入 `speaking`（`toolActive === 0` 时 `thinking` 置假；工具轮次中保持真）。
- 任何**非 backchannel** run 的真终态（包括**完全无音频**的 run，如 `response.created(speech)` 后直接 `response.ended`）：若已无其它活跃非 backchannel run 且 `toolActive === 0` → 假；若仍有其它活跃 run，则"仍有等待音频的 run"为真、否则为假。
- 工具轮次（`function_call`）期间保持真且 `toolActive > 0`；`response.done` 携带 `function_call` 不是终态，工具输出提交结算时 `toolActive` 递减。
- **10 s 看门狗**：当 `thinking` 为真、且无活跃非 backchannel run、`toolActive === 0`、无 pending（`interactions + credentials`）时开始计时；10 s 内条件不变则置假并发内部 `state` delta。pending（交互/凭据）与工具、活跃 run 都会**暂停/清除**该看门狗（pending 本身不置真 thinking）。
- backchannel run 不驱动 `thinking`（结束 backchannel 也不清除由别的原因置真的 thinking）。
- 通话离开 `attached` 到 `reconnecting` / `offline` / `idle` / `error` 时清除 thinking（见 §3.7–§3.9）。

### 3.4 `speaking`

- 某**非 backchannel** run 的首个已冲刷音频块（`onAudioOut` 冲刷时机：比 MOSS 首块晚一块；单块 run 在 `response.audio.done` 冲刷时同样触发；终态帧 / 挂断 / 打断路径先冲刷承运块再上报终态，因此单块回复同样产生 `audio.started` + `playback(host-sent)`）→ 真。
- `speaking` 由 run 集合派生：存在"活跃、非 backchannel、`audio` 为 `streaming` 或 `scopeEnded`"的 run。
- 某 run 真终态（`last:true` 承运块冲刷 / `onRunAudioEnd` / 终态帧 `response.ended|done|interrupted|audio.stop` / 本地 barge-in / hangup / reconnect / error）→ 该 run 结束；**若无其它在播 run 则假**。
- `scopeEnd`（`response.audio.done`）**不是**终态：`run.audio` 变 `scopeEnded`，`speaking` 保持真，直到真终态。
- backchannel run 不驱动 `speaking`（仍出现在 `run`/delta 里）。
- 真终态之后才冲刷的 `last:true` 承运块不会让已结束的 run 回到 `speaking`；没有 run 记录的未知 run 的 `last:true` 承运块被忽略（不会新建活跃 run 或进入 `speaking`）。而真终态之后同 run 的非终态续段音频会重开该 run（与 Manager 的 `onConnectionAudio` 重开语义一致）。

### 3.5 音频事件与 `scopeEnd`

- 只读流**不逐音频块发事件**。`audio.started {runId, turnId}` 只在 run 的首个已冲刷音频块（或 `scopeEnded`/已结束 run 的续段重新开流）发出；`audio.scopeEnd {runId}` 在带 `scopeEnd:true` 的已冲刷块发出。
- `onAudioOut` 的冲刷时机导致"首个 `audio.started` 可能晚一块"；被缓冲但尚未冲刷的块不会让 phase 变 `speaking`。
- `last:true` 本身不结束 run；真终态由 §3.4 的信号完成。真正的结束原因通过以下映射进入 `run.end`：`response.ended → ended`、非工具轮次的 `response.done → done`、`response.interrupted → interrupted`、`response.audio.stop → audio-stop`、本地打断 → `barge-in`、挂断 → `hangup`、重连/离线提交 → `reconnect`。`finishAudioRun` 的超时/工具续答失败等内部原因归并为 `ended`。

### 3.6 `playback`（run 级播放状态，正交）

| state | 触发 | 含义 |
| --- | --- | --- |
| `host-sent` | Host 冲刷出该 run 的真实下行音频（每次 `audio.started` 时，且 `audio.started` 之后立即发 `playback` delta） | **已下发**：Host 已把音频交给下行订阅者/网关；不是播放回执。 |
| `played-run` | `onPlaybackEvent({kind:'playedRun'})`（真实客户端回执） | **已播完**：客户端报告整 run 真实播完。 |
| `interrupted` | `onPlaybackEvent({kind:'interrupted'})`（真实客户端回执） | **被打断**：客户端报告播放被打断。 |
| `auto-completed` | `onAutoPlaybackCompletedTimer` 成功代发 `playback.completed` 时 | **自动兜底**：Host 代发回执，**不算真实播放**，永不用 `played-run` 表示。 |

- 逐块的 `played`（chunk 级回执）**不公开**，不产生 `playback` delta。
- 播放回执不结束 run、不改变 phase；`playback` 字段始终是"最新一条 run 级播放状态"（重复回执会再次发 delta 并更新时间）。
- 新 `callEpoch` 时 `playback` 清空。

### 3.7 多 run 与 `callEpoch`

- run 表是 `Map<runId, …>`，**按 `callEpoch` 隔离**：`callEpoch` 变化时旧 epoch 的 run 直接丢弃（**不发**旧 run 的 `run.end`），`playback`、`lastError` 随新样本重置，`listening/thinking/speaking` 清空；`seq` 不清零。所有 run / speech 级信号都携带产生它的 `callEpoch`（Manager 按连接代次打标）：与当前 epoch 不一致的迟到信号——旧 `last:true` 承运块、旧非终态音频、旧 `response.created`、旧 speech / 终态 / 打断 / 播放信号——一律忽略，不产生 delta、不新建或复活 run、不改变 snapshot；旧 epoch 的定时器同样被丢弃。
- `callEpoch` 不变时按 `runId` 聚合：phase = 所有活跃 run 的聚合（任一个非 backchannel 在播 → `speaking`；否则任一等待音频的活跃 run → `thinking`）。`run` 字段取最近更新的活跃 run，否则最近更新的已结束 run。
- run 表有界（256）；溢出时优先淘汰最旧的已结束 run，其次最旧的 run。重复终态幂等忽略。

### 3.8 打断、挂断、重连、错误与 `offline` 合并

- **本地 barge-in**（`interruptPlayback()`，来自 RPC `call.interrupt`、网关打断或客户端 interrupt 的既有路径）：先把仍缓冲的最后一块按 `last:true` 冲刷（若该 run 尚未开始流式，这会先产生 `audio.started` + `playback(host-sent)`），再发 `barge-in {source:'local', runId}`，再对受影响的活跃 run 发 `run.end {reason:'barge-in'}`（`runId` 为空时结束全部活跃 run）。真终态之后才到达的 `last:true` 尾块不会让 run 回到 `speaking`。
- **上游打断**（MOSS `response.interrupted` 帧）：先冲刷该 run 的 `last:true` 承运块（尚未流式的单块 run 先产生 `audio.started` + `playback(host-sent)`），再发 `barge-in {source:'moss', runId}` + 对应 `run.end {reason:'interrupted'}`。若该 run 正处于工具轮次、Manager 推迟了真终态，则真终态由 `finishAudioRun` 报告为 `run.end {reason:'interrupted'}`（不另发 barge-in）。
- **工具轮次**：`response.done` 含 `function_call` **不是**终态；Manager 推迟同 run 的首个终态，直到续答音频或第二个终态确认。期间不结束 run。`function_call_arguments.done` / 派发 / 输出提交结算通过 `tool` delta 更新 `toolActive`。
- **挂断 / teardown**：先把仍缓冲的最后一块按 `last:true` 冲刷（若该 run 尚未开始流式，先产生 `audio.started` + `playback(host-sent)`），再对仍活跃的 run 发 `run.end {reason:'hangup'}`，随后 `state` delta 到 `idle`；`listening/thinking/speaking` 清空。终态帧（`response.ended|done|interrupted|audio.stop`）同样在 `finishAudioRun` 冲刷承运块之后再上报 `run.end`，与挂断顺序一致。
- **重连**：`callState` 变 `reconnecting` 时活跃 run 发 `run.end {reason:'reconnect'}`，清空 listening/thinking/speaking；重配成功后 `callState: 'attached'`，phase 回到 `idle`。
- **错误**：`error` delta 仅在 `lastError` 的错误码/可恢复性变化时发出（`{code, recoverable}`）；`lastError` 被清空时不发 `error` delta（字段变 `null`）。可恢复错误不改变 `callState`。致命错误使 `callState: 'error'`、phase `error`：活跃 run 被丢弃（`run.audio: 'ended'`，**不发** `run.end`，因为 v1 没有 `error` 结束原因），标志清空。`lastError.code` 缺失时归一为 `'unknown'`。
- **`offline` 合并**：`callState` 变 `offline` 时**不立即发布**；启动 300 ms 合并窗口。窗口内到达任何更新状态（含 `error`）都丢弃 `offline`（避免致命错误前闪现）。窗口走完仍为 `offline` 才发布 `state` delta（`callState: 'offline'`，phase 通常 `idle`），并把活跃 run 以 `run.end {reason:'reconnect'}` 结束、清空 listening/thinking/speaking。旧 `callEpoch` 的待提交 offline 会被丢弃。
- **去重**：Manager 因静音、设置、任务、交互等重复 `notifyState()` 只产生真实字段变化的 delta（样本 diff）；相同状态不发事件。

## 4. SSE 传输

### 4.1 本机 owner-only 路由

- 路径：`GET /api/moss-concertante/events`（常量 `VOICE_EVENTS_PATH`）；`methods: ['GET']`、`requestBody: 'buffered'`，经 `ctx.connection.fetch.register` 注册。DSH Host Connection 对精确 Fetch 路由做 owner 校验：**非 owner → 403**（该保证来自 DSH，不由本插件重复实现）。
- 守卫：`typeof ctx.connection?.fetch?.register === 'function'`。旧版 DSH 不注册、只记一条 `debug` 日志；插件其它功能（含 RPC）不受影响。注册失败只记 `warn`。
- 响应头（无 `Content-Length`）：
  - `content-type: text/event-stream; charset=utf-8`
  - `cache-control: no-cache, no-transform`
  - `connection: keep-alive`
- GET + `requestBody: 'buffered'` 走 DSH 桥的正常流式分支（`res.writeHead` 逐 chunk 写、尊重背压、客户端断开触发 `request.signal` abort），不会落入 `Connection: close` 路径。
- 帧：
  ```text
  event: voice
  id: <seq>
  data: <VoiceActivityEvent JSON>

  ```
  以及心跳注释行 `: ping\n\n`，每 15 s 一次。
- 连接建立即发一帧 `type: 'snapshot'`（`id` 为该状态的 `seq`），之后只发 delta。**不重放历史**：忽略 `Last-Event-ID`，重连即新快照，由快照重新同步。
- **每连接有界队列**：最多 64 条待发 delta。溢出时丢弃最旧 delta 并标记需要重同步；下一次发送前先取最新快照（`id` 为最新 `seq`）发 `type: 'snapshot'`，并丢弃已被该快照覆盖的排队 delta。publisher（Manager 的同步事件派发）只做 O(1) 入队/置位，**永不等待消费者**；慢消费者只会丢自己的中间 delta，不会阻塞语音链路。
- **背压**：基于 `ReadableStream` 的 pull 模型（默认 HWM=1），每次 pull 至多 enqueue 一帧，内部流队列至多 1 块；队列/心跳仅在消费者拉取(或等待下次帧)时发出。心跳是合并的（多次到期只保留一次待发）。
- **断开清理**：`request.signal` abort、`ReadableStream.cancel()` 或插件卸载 `closeAll()` → 取消 tracker 订阅、清除心跳 interval、关闭 controller、释放挂起 pull；幂等。插件入口把"关闭所有 SSE 连接 + 移除路由 + 撤回进程内门面"挂进**既有** `ctx.effect` 释放器（RPC 通道移除仍是原来的独立 effect）。
- 进程内门面 `onVoiceActivity`/`getSnapshot` 的行为与 SSE 同源：`onVoiceActivity` 同步回调、逐个 `try/catch`、绝不 `await`；回调抛错只被吞掉，不影响其它订阅者或 Manager。

### 4.2 网关 `GET /events`（设备 Bearer 鉴权）

插件自建网关（`RemoteGateway`，与 `/audio` 同一组监听地址：回环 + 可选的显式 Tailscale 地址）在 `GET /events` 上提供同一事件流的只读 SSE：同一 `VoiceActivityEvent`、同一帧格式、连接即快照、之后 delta、`id` = `seq`、不重放历史、15 s 心跳、每连接有界队列与快照重同步、只读无上行。实现位于 [`src/gateway/events.ts`](../src/gateway/events.ts)（`GatewayVoiceEventStreams`），由 `src/gateway/server.ts` 的 HTTP 路由最小接线；帧格式化（`formatVoiceActivityFrame`）、响应头（`VOICE_EVENTS_HEADERS`）、心跳帧/间隔（`VOICE_EVENTS_HEARTBEAT_FRAME` / `VOICE_EVENTS_HEARTBEAT_MS`）与队列上限（`VOICE_EVENTS_MAX_QUEUE`）直接复用 `src/voice-activity-sse.ts`，因此与本机 owner-only 路由逐帧同形，**没有新增或改名字段（契约 v1 零偏差）**。

**路径与方法**

- 路径：`GET /events`（网关基础 URL 同 §3）。只有 `GET` 建立 SSE；其它方法在通过设备 Bearer 门禁之后返回 `405 method-not-allowed`（`Allow: GET`），按既有错误包络并 `Connection: close`。
- 响应：`200`，`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`；**不发送 `Content-Length`**，不走 `sendJson`（因此没有 `Connection: close`、也不 `end()` 在首帧后）。HTTP/1.1 下由 Node 用 chunked 编码持续写出，响应在连接生命周期内保持打开。

**鉴权（与既有 HTTP 路由同一门禁）**

- 顺序与 `GET /state` 等既有端点完全一致：源地址白名单（`sourceAllowlist`，失败 `403 forbidden-source`）→ `Origin` 白名单（`allowedOrigins`，失败 `403 forbidden-origin`）→ 同源认证失败节流（超预算 `429 too-many-requests`，带 `Retry-After`）→ `Authorization: Bearer <device token>`。`POST /pairing/redeem` 之外的所有路由只接受**设备令牌**（无 `kind` 的旧记录也算设备令牌）；配对令牌（`kind:'pairing'`）恒为 `401`。
- **没有回环豁免**：从 `127.0.0.1` / `::1` 连接同样必须带有效设备 Bearer 令牌。**不接受 `/audio` 的一次性 audio ticket**（`mlga_...`）；ticket 只在 WS `/audio` 升级且仅回环时被消费，对 HTTP `/events` 无效且不会被消耗。也不依赖 DSH owner 身份 / Cookie。
- 认证失败：缺令牌或无效令牌 → `401 unauthorized`（错误包络 + `Connection: close`），且与既有路由一样按源地址计入认证失败预算；认证成功清除该源地址的失败计数。新请求每次重新校验令牌（带既有短缓存/吊销 epoch 规则）。
- 宿主（`GatewayHostPort`）未实现可选的只读钩子 `onVoiceActivity` / `getVoiceActivitySnapshot` 时，已认证的 `GET /events` 返回 `501 voice-events-unavailable`；网关其它端点不受影响（`GlobalVoiceManager` 已实现二者）。

**帧**

```text
event: voice
id: <seq>
data: <VoiceActivityEvent JSON>

```

- 连接建立后的第一帧恒为 `type: 'snapshot'`（`id` 为该状态 `seq`，`delta: null`，`reason: 'snapshot'`）；之后只发 `type: 'delta'`，`id` 恒等于 `data.seq` 且随事件单调递增。先向 Manager 订阅、再取快照并同步写出首帧，因此快照之后不会丢失已发生的 delta。
- **不重放历史**：忽略 `Last-Event-ID`；重连即新快照，由快照重新同步。订阅者可用 `id` 作为游标，但不能要求补发旧事件。
- 心跳：每 15 s（`VOICE_EVENTS_HEARTBEAT_MS`）一次 SSE 注释帧 `: ping\n\n`（`VOICE_EVENTS_HEARTBEAT_FRAME`）；心跳到期与多次到期合并为一次待发。心跳不占用 `id`、不携带 `data:`、不推进 `seq`；有待发数据帧时优先发数据，空闲时再发心跳。测试/高级选项 `voiceEventsHeartbeatMs` 可覆盖间隔，默认值即契约值 15000。
- `data` 是 `voice-activity.ts` 定义的完整 `VoiceActivityEvent`（`v: 1`），字段、枚举、`phase` 推导与 §5 不公开清单完全沿用本契约；网关层**不增删任何字段**，也永不发送音频/字幕/交互 payload。注释行也不是 `voice` 事件。

**有界队列、背压与重同步（每连接）**

- 每连接最多保留 64 条待发 delta（`VOICE_EVENTS_MAX_QUEUE`；测试/高级选项 `voiceEventsMaxQueue` 可覆盖，默认即契约值 64）。溢出时丢弃**最旧**的待发 delta、累计丢弃计数并置位“需要快照重同步”。
- 需要重同步时，下一次发送**先取最新快照**（`getVoiceActivitySnapshot()`，`id` 为最新 `seq`）发一帧 `type:'snapshot'`，并丢弃队列中已被该快照覆盖的 delta（`seq <= snapshot.seq`）；随后才继续发更新的 delta。慢消费者只会看到中间 delta 被合并/丢弃，最终状态一定由快照校正；**delta 不保证逐条送达**，不要用 delta 计数做业务账本。
- **publisher 永不阻塞**：Manager 的同步事件派发 → 网关监听器只做有界入队/置位并用 `setImmediate` 安排一次 flush；它**不 `await`、不在该回调里同步写 socket**。心跳定时器同样只置位并安排 flush。
- flush 循环向 `ServerResponse.write()` 逐帧写：返回 `true` 时继续写队列中的下一帧（队列本身最多 64 条）；返回 `false` 时立即停止并等待 `'drain'`，期间新事件只进入有界队列（继续按上面的溢出规则丢最旧 + 置位重同步）。这样 Node 可写缓冲不会因待发 delta 而无界增长；`'drain'` 后恢复 flush（若期间溢出则先补最新快照）。socket 断开/出错时立即停止 flush 并清理。

**生命周期：重验、吊销、断开与 dispose**

- 每个连接把已认证的设备令牌（仅内存中用于重验，不序列化、不写日志）与 `sha256(token)` 绑定到网关的 `/events` 连接集合。
- **周期重验**：镜像已建立 WS 的行为，网关现有的 `recheckTimer`（`tokenRecheckIntervalMs`，默认 30 s）每轮除 WS 外也遍历所有打开的 `/events` 连接，用 `verifyTokenForRequest(token)` 按同样的短缓存/吊销 epoch 规则复查（缓存不越过令牌 `expiresAt`）。结果为 `invalid`（被移除、过期、吊销等）→ **立即结束该 SSE 响应**；临时性的校验 `error` 不会中断健康连接（与 WS 的 `invalid` 规则一致）。
- **吊销即关**：`attachHost` 里对 `tokens.onTokenRevoked` 的既有订阅同样驱动 `/events`：收到被吊销令牌的 `tokenHash` 时，`handleTokenRevoked` 在关闭匹配 WS 的同时立即结束所有绑定该令牌的 SSE 响应；不等待下一次周期重验。新请求随即 `401`。吊销令牌之后该源地址的后续失败仍受既有认证失败节流约束。
- **客户端断开**：`res` 的 `close` / `error` → 取消 Manager 语音订阅、清除心跳 interval 与挂起的 flush handle、清空队列、结束响应并从连接集合移除（释放令牌关联）；幂等，之后的事件不再写任何字节。
- **dispose / 插件卸载**：`RemoteGateway.dispose()` 在关闭 HTTP 监听器与 host 订阅之前调用 `voiceEvents.closeAll()`，结束所有 `/events` 响应并清理每个连接的订阅/定时器。插件卸载沿用既有 `ctx.effect` 先 `await gateway.dispose()` 再销毁 Manager，因此不需要额外卸载钩子；`/events` 不会在卸载后残留下游订阅。

**只读边界与限制**

- 该连接是纯下行只读流：不接受音频、静音、打断、通话控制、交互应答、凭据或任何控制命令；不调用 host 的 `sendAudioUp`/`mute`/`interrupt`/`startCall`/`stopCall`/`answerInteraction`/`setCredential`。它不产生输入事件，也不回显任何可变状态。
- **不扩展 `/audio`**：不共享其 WS 连接对象/生命周期/静音与音源仲裁/背压队列/ticket 语义；纯 `/events` 订阅者不计入网关的 `/audio` 连接统计或“是否存在远程音频客户端”，也不会接收音频/字幕帧；`/audio` 的帧、鉴权与行为完全不变。现有 HTTP 端点（`/state`、`/control/*` 等）的响应语义与 `Connection: close` 规则也不变。
- 无历史回放缓冲；每连接独立队列与心跳，连接数不受 `/audio` 连接上限影响（每个 `/events` 连接仅占一个 SSE 响应与一个 Manager 语音订阅），由每个连接的断开/吊销/`dispose()` 回收。
- 与 §4.1 本机 owner-only 路由的区别：路径是网关的 `/events` 而非 `/api/moss-concertante/events`；认证是**设备 Bearer 令牌**（加网关源地址/Origin 白名单与认证失败节流、周期重验、吊销即关），不是 DSH owner 身份（因此不适用 `/api/...` 的 403 owner 校验，也不接受 cookie）；传输层是 `node:http` 的 `ServerResponse` 而不是 WHATWG `Request`/`Response` 的 `ReadableStream`（后者靠流 pull 背压，前者靠 `res.write()` 返回 `false` + `'drain'`，但队列上限、溢出补最新快照、合并心跳、首帧快照与帧格式完全一致）。两者共享同一 Manager 只读源、同一 v1 事件与同一帧编码，互不经过对方。
- 兼容性：旧版 `GatewayHostPort` 未实现可选钩子 → `/events` 返回 `501`，既有 HTTP/WS 端点照常工作；没有新增依赖、配置项或 wire 字段。`/events` 目前不需要 Android 客户端支持，供手机或外部进程直接消费。

## 5. 不公开清单

只读流**永远不包含**：

- PCM/音频数据、音频块 id、采样率、时长，逐音频块事件；
- 字幕/转写/草稿文本或任何模型文本（`input.completed.outcome` 仅接受匹配 `^[a-z0-9_.:-]{1,64}$` 的机器码，其余一律归一为 `'unknown'`，不含文本）；
- 工具名、参数、输出、审批/提问/计划内容、交互 payload、凭据 ref 或值；
- `lastError.message`（只有 `code`）与任何错误详情；
- MOSS API key、设备令牌、audio ticket、cookie、授权头；
- 原始帧转储或未列入本契约的字段。

公开的仅限：枚举与标志、标识与序号（`seq`/`callEpoch`/`callId`/`runId`/`turnId`/`runIdSource`）、时间戳、计数、错误码与版本字段 `v`。

## 6. 兼容性与版本

- `v: 1` 固定；任何字段/枚举/语义的新增或变更都需评审并升 `v`。
- 消费方应忽略未知字段、以 `snapshot` 为状态权威；不认识的事件类型忽略即可。
- delta 不保证逐条送达（慢消费者会被合并到快照）；不要用 delta 计数做业务账本。
- 本机 SSE 路由依赖 DSH `ctx.connection.fetch.register`（0.4.0-alpha.1 起）；更老的 DSH 仅 degrade 到进程内接口（若 `ctx.provide` 可用）。网关 `GET /events` 由 `src/gateway/events.ts` + `RemoteGateway` 独立提供，不依赖 DSH fetch 路由；宿主未实现只读钩子时该端点返回 `501`，不影响其它端点。
