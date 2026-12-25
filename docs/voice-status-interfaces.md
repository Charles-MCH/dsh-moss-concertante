# MOSS 协奏 · 对外公开接口清单（只读语音状态流 v1）

> 本轮新增的**只读**语音状态流的对外接口速查：有什么入口、怎么连、返回什么、有什么保证。
> 完整契约（phase 派生规则、边界语义、传输细节）见 [`voice-status.md`](./voice-status.md)；本文只做接入方视角的记录。
> 本流**不改变**通话、音频、既有 RPC 端点与网关 `/audio` 的任何行为。

## 1. 三条入口

| # | 入口 | 消费者 | 鉴权 | 状态码 |
| --- | --- | --- | --- | --- |
| 1 | 进程内 Cordis service `mossConcertanteVoice` | 本机其它 Host 插件 | 同进程，无网络鉴权 | — |
| 2 | `GET /api/moss-concertante/events`（SSE） | 本机 DSH Web 页面 / 本地客户端插件 | DSH owner 身份（同源凭证） | `200` / `401` 未登录 / `403` 非 owner / `404` 路由未注册 |
| 3 | 网关 `GET /events`（SSE） | 手机 / 外部进程（局域网或 Tailscale） | 设备 Bearer 令牌 | `200` / `401` / `403` / `405` / `429` / `501` |

三条入口**同源**：同一 Manager 只读源、同一 `VoiceActivityEvent`（`v: 1`）、同一帧编码。

### 1.1 进程内门面（入口 1）

```ts
interface MossConcertanteVoiceService {
  onVoiceActivity(listener: (event: VoiceActivityEvent) => void): () => void; // 返回退订函数
  getSnapshot(): VoiceActivityEvent;                                          // 权威当前状态
}
```

- 声明 `inject: ['mossConcertanteVoice']` 后读 `ctx.mossConcertanteVoice`（或 `ctx.get('mossConcertanteVoice')`）。**不要**依赖遗留的非枚举属性 `ctx.mossConcertante`（它不是 Cordis service）。
- 回调**同步**调用、逐个 `try/catch`、**绝不 `await`**；某个订阅者抛错不影响其它订阅者与语音链路。
- 随插件 fiber 卸载自动撤销；消费方用 `ctx.effect(() => off)` 退订。

### 1.2 本机 owner-only SSE（入口 2）

- 路径常量 `VOICE_EVENTS_PATH = '/api/moss-concertante/events'`；仅 `GET`；`requestBody: 'buffered'`。
- 经 `ctx.connection.fetch.register` 注册，**owner 校验由 DSH 保证**（非 owner `403`），本插件不重复实现。
- 旧版 DSH 缺少该 API 时**不注册**、只记一条 `debug` 日志，插件其它功能（含 RPC）不受影响；注册失败只记 `warn`。
- 页面内用 `fetch(..., { credentials: 'same-origin' })` + `ReadableStream`，或用 `EventSource`（同源默认带凭证）均可。**不要**依赖 `Last-Event-ID` 补历史（本流不重放）。

### 1.3 网关只读 SSE（入口 3）

- 与 `/audio` 同一组监听地址（回环 + 可选的显式 Tailscale 地址），路径 `GET /events`。
- 鉴权顺序与既有 HTTP 端点一致：源地址白名单（`403 forbidden-source`）→ `Origin` 白名单（`403 forbidden-origin`）→ 认证失败节流（`429 too-many-requests` + `Retry-After`）→ `Authorization: Bearer <设备令牌>`。
- **没有回环豁免**（回环同样要设备令牌）；配对令牌与 `/audio` 的一次性 audio ticket 对本端点一律 `401`；不依赖 DSH owner 身份或 cookie。
- 仅 `GET`；其它方法在通过鉴权后返回 `405` + `Allow: GET`。
- 令牌**周期重验**（默认 30 s，失效即结束该响应）与**吊销即关**（不等下次重验）；新请求随即 `401`。
- 宿主未实现可选只读钩子时返回 `501 voice-events-unavailable`，网关其它端点不受影响。
- **纯下行只读**：不接受音频、静音、打断、通话控制、交互应答、凭据；不计入 `/audio` 连接统计，也不会收到音频/字幕帧。

## 2. 帧与响应头

```text
event: voice
id: <seq>
data: <VoiceActivityEvent JSON>

```

心跳（每 15 s 一次，注释行；不占 `id`、不带 `data:`、不推进 `seq`）：

```text
: ping
```

两条 SSE 的响应头相同，且**不发送 `Content-Length`**：

- `content-type: text/event-stream; charset=utf-8`
- `cache-control: no-cache, no-transform`
- `connection: keep-alive`

## 3. 订阅语义：保证与不保证

| 主题 | 保证 |
| --- | --- |
| 首帧 | 连接建立即发一帧 `type: 'snapshot'`（`delta: null`、`reason: 'snapshot'`、`id` = 当前 `seq`）。先订阅再取快照，不会漏掉快照之后发生的 delta |
| 之后 | 只发 `type: 'delta'`，`id` 恒等于 `data.seq` |
| 历史 | **不重放**：忽略 `Last-Event-ID`；重连即新快照，由快照重新同步 |
| `seq` | 每个成功发布的 delta 恰好 `+1`；在 Manager 实例内单调递增，**不随通话 / `callEpoch` 重置**（插件实例重建后从 0 重新开始） |
| 顺序与完整性 | 每连接有界队列 **64**；溢出时丢弃**最旧** delta，并在下一次发送前补最新快照。**delta 不保证逐条送达**，不要用 delta 计数做业务账本 |
| 慢消费者 | publisher 只做 O(1) 入队/置位，**永不等待消费者**；慢消费者只丢自己的中间 delta，不阻塞语音链路 |
| 心跳 | 15 s 一次注释帧；多次到期合并为一次待发 |
| 断开 | 客户端断开 / abort / 插件卸载 → 退订、清心跳、关流，幂等 |
| 兼容 | 消费方应忽略未知字段与未知 delta 事件类型；以 `snapshot` 为状态权威 |

## 4. 事件字段速查（`v: 1`）

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `v` | `1` | 契约版本，固定；字段/枚举/语义的新增或变更需评审并升 `v` |
| `seq` | number | 单调序号（SSE 的 `id`） |
| `at` | number | 事件时刻（epoch ms） |
| `type` | `'snapshot' \| 'delta'` | 快照 / 增量 |
| `phase` | VoicePhase | `idle / listening / thinking / speaking / connecting / reconnecting / error` |
| `prevPhase` | VoicePhase \| null | 该 delta 使 phase 变化时为旧 phase，否则 `null`（snapshot 恒 `null`） |
| `reason` | string | 机器码；snapshot 为 `'snapshot'`，其余等于 `delta.event` |
| `since` | number | 当前 phase 的起始时刻 |
| `callState` | string | `idle / connecting / attached / paused / reconnecting / offline / error` |
| `callEpoch` | number | 通话代次；**`runId` 必须与它一起用**才唯一 |
| `callId` | string \| null | 通话标识 |
| `recoverable` | boolean | Manager 的可恢复状态 |
| `standby` | boolean | `callState === 'paused'`（服务端待机） |
| `muted` | boolean | 全局静音层（不含单连接显式静音） |
| `listening` / `thinking` / `speaking` | boolean | 三个正交标志；phase 由它们与 `callState` 派生 |
| `toolActive` | number | 进行中的前台工具调用数（不含名称/参数/结果） |
| `pending` | object | `{ interactions, approvals, questions, credentials }` 计数；`approvals + questions = interactions` |
| `run` | object \| null | `{ runId, runIdSource: 'moss' \| 'local', turnId, kind: 'speech' \| 'backchannel' \| 'unknown', audio: 'pending' \| 'streaming' \| 'scopeEnded' \| 'ended' }`；最近更新的活跃 run，否则最近更新的已结束 run |
| `playback` | object \| null | `{ runId, state: 'host-sent' \| 'played-run' \| 'interrupted' \| 'auto-completed', at }`；最新一条 run 级播放状态 |
| `lastError` | object \| null | `{ code }`——**只有错误码，永不含 message** |
| `delta` | object \| null | 一次性事件（snapshot 为 `null`） |

**phase 优先级**：`error > reconnecting > connecting > listening > speaking > thinking > idle`。`offline` 没有独立 phase（看 `callState`）；`paused` 用 `standby` 表达。

**delta 事件类型**：`input.speech.started` / `input.speech.stopped` / `input.completed{outcome,runId}` / `response.created{kind,runId,runIdSource,turnId}` / `audio.started{runId,turnId}` / `audio.scopeEnd{runId}` / `run.end{runId,reason}` / `barge-in{source,runId}` / `playback{runId,state}` / `tool{active}` / `interaction{pending}` / `mute{muted}` / `state{callState,callEpoch,callId,recoverable}` / `error{code,recoverable}`。

- `run.end.reason`：`ended / done / interrupted / audio-stop / barge-in / hangup / reconnect`
- `barge-in.source`：`local / moss`
- 看门狗、`offline` 合并窗口提交等**没有对应上游帧**的内部重算发 `{ event: 'state', ... }`

**容易踩的几点**：

- `scopeEnd`（`response.audio.done`）**不是**终态：`run.audio` 变 `scopeEnded`，`speaking` 保持到真终态。
- `playback.host-sent` 只表示 Host 已把音频交给下行，**不是**播放回执；`auto-completed` 是 Host 代发的**自动兜底**，不算真实播放。
- `speaking` 表示 Host 正在输出音频，**不代表客户端已实际出声**。
- `input.completed.outcome` 只接受 `^[a-z0-9_.:-]{1,64}$` 的机器码，其余一律归一为 `'unknown'`（缺失为 `null`）。
- `runIdSource: 'local'` 是本地合成/预分配 id（`local-run-N`）；Manager 解析出真实 run id 后会同 turn 对账（重命名或撤销占位），不会留下幽灵 run。

## 5. 不公开清单

只读流**永远不包含**：PCM/音频数据与逐音频块事件；字幕/转写/草稿与任何模型文本；工具名、参数、输出；审批/提问/计划内容与交互 payload；凭据 ref 或值；`lastError.message` 与任何错误详情；MOSS API key、设备令牌、audio ticket、cookie、授权头；原始帧转储或未列入契约的字段。

公开的仅限：枚举与标志、标识与序号（`seq`/`callEpoch`/`callId`/`runId`/`turnId`/`runIdSource`）、时间戳、计数、错误码与版本字段 `v`。

## 6. 最小接入示例

### 6.1 本机 Host 插件（进程内）

```js
export const inject = ['mossConcertanteVoice'];

export function apply(ctx) {
  const voice = ctx.mossConcertanteVoice;
  const off = voice.onVoiceActivity((event) => {
    // 用 event.phase / event.delta 做动效；不要在这里阻塞或 await
  });
  ctx.effect(() => off); // 卸载时退订
}
```

### 6.2 本机页面 / 客户端插件（SSE）

```js
const res = await fetch('/api/moss-concertante/events', {
  headers: { Accept: 'text/event-stream' },
  credentials: 'same-origin',
});
const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let index;
  while ((index = buffer.indexOf('\n\n')) >= 0) {
    const raw = buffer.slice(0, index);
    buffer = buffer.slice(index + 2);
    if (!raw.trim() || raw.startsWith(':')) continue; // 心跳注释行
    const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
    if (!dataLine) continue;
    const event = JSON.parse(dataLine.slice(5).trim()); // 服务端恒发 event: voice
    // event.type === 'snapshot' 是权威状态；delta 用于一次性动效
  }
}
```

参考实现：本地桥接插件 `dsh-moss-vizor-bridge`（私有仓库，不在公开仓库内）——把 phase 映射到 VIZOR 的 `vizor-silk-state` 四档（`listening/thinking/speaking/idle`；`connecting`/`reconnecting → thinking`，`error → idle`），含 2 s 心跳重发、指数退避重连、30 s 陈旧回退、永久停止复位光球。

### 6.3 手机 / 外部进程（网关）

```bash
curl -N -H "Authorization: Bearer <设备令牌>" -H "Accept: text/event-stream" \
  http://<电脑的局域网或 Tailscale 地址>:<网关端口>/events
```

（本机当前网关端口为 `17862`；端口与监听地址由网关配置决定。）

## 7. 本轮改动索引

- **新增**：`src/voice-activity.ts`（契约类型 + 纯逻辑 tracker）、`src/voice-activity-sse.ts`（帧格式化、队列、心跳与 owner-only 连接）、`src/gateway/events.ts`（网关只读连接）、`docs/voice-status.md`（完整契约）、本文。
- **修改**：`src/manager.ts`（只读观察器，只在既有路径追加同步观察调用，不改语音热路径语义）、`src/index.ts`（进程内门面 + owner-only 路由 + 卸载清理）、`src/gateway/ports.ts` 与 `src/gateway/server.ts`（`GET /events` 最小接线，**`/audio` 零改动**）、`docs/client-protocol.md` 与 `docs/architecture.md`（指针）。
- **测试**：`test/voice-activity.test.mjs`、`test/voice-status-manager.test.mjs`、`test/voice-status-sse.test.mjs`、`test/gateway-events.test.mjs`。

## 8. 验证记录（2026-12-26）

- **单测**：Host `node --test --test-concurrency=4 test/*.test.mjs` 710 通过 / 0 失败；Client 86 通过；`test/diagnostics-parity.test.mjs` 4 通过；`tsc --noEmit` 0 错。
- **真实环境**：
  - 网关无令牌 `GET /events` → `401`（端点在线且在鉴权之后）。
  - 页面内以 owner 身份 `GET /api/moss-concertante/events` → `200` + `text/event-stream` + 无 `Content-Length`。
  - 真实通话 41 帧审计：四档齐全且顺序正确；**0 个可疑字符串**；单帧最大 796 字节；`runIdSource` 全为 `moss`。
- **尚未在真机验证**：真实设备令牌的鉴权/吊销/周期重验、Tailscale 下的长连接、网关 `501` 兼容路径（目前只有 fake 宿主覆盖）。
