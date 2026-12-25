# 更新记录

## v0.0.2 — 2026-12-25

### 修复

- **续接旧 MOSS 会话被拒导致通话立即失败**：MOSS 会话与 attach 时的 `user` 身份双向绑定；当默认 `user` 变化（例如改名或设置了新的稳定 userId）后，插件仍会拿旧 `user` 的会话 id 去续接，被服务端以 `1008 Session request rejected` 直接关闭。现在首次 attach 与通话中重连的"续接"被拒时，会自动新开一条连接用全新会话重试一次（最多一次、不循环），并且只在 `user` 与记录一致时才自动续接（`manager-state.json` 新增 `lastMossUserId`；没有该字段的旧状态视为不可信，走全新会话）。

### 安装

- **`@mossai/mosslive` 改为可选依赖**：它只被 `scripts/probe/` 的探针脚本使用，而其平台限制（仅 darwin/linux）会让 Windows 上 `npm install` 直接失败。改为可选依赖后 Windows 可正常安装与构建；缺少该 SDK 时构建与全部测试均通过。在 Windows 上运行探针需先执行 `npm install --force --os=linux`，跑完用 `npm ci` 恢复。

## v0.0.1 — 2026-12-25

**首个公开版本。** 此前为私有开发，git 历史未公开；本版本起的仓库历史可供追溯。

### 新增与主要能力

- **全局语音前台**：整个 DSH Host 共用一通 MOSS 协奏全双工语音通话，支持开始、静音、打断播报、挂断、状态显示与短时断线自动重连；入口不随当前会话切换，重复开始不会开第二通。
- **官方 client delegation**：任务经 MOSS 官方客户端委派进入 owner 白名单会话的主代理上下文执行；目标会话与派生工作区严格由白名单决定。支持进度与最终回执、未送达回执的本地排队与摘要恢复。
- **提问与审批**：普通提问可语音播报并在 PC/手机作答；权限审批与意图审批（CUA 应用访问 / plan-review）必须由人明确批准或拒绝，语音与回执不可代答。双端竞速由 Host 裁决。
- **凭据管理**：设置页录入 `MOSS_LIVE_API_KEY` 与命名用户凭据；每个用户凭据有独立的“允许后端模型读取”开关（默认关闭）；凭据明文不进入语音、转写、字幕或日志。
- **桌面 UI**：`shell.overlay` 全局浮动按钮与展开面板（通话控制、当前目标、任务、实时字幕、审批/提问卡片、凭据录入提醒）；DSH 设置中的“MOSS 协奏”分区。
- **桌面本地音频**：本机浏览器经回环网关 `/audio` 与一次性 audio ticket 使用电脑麦克风/扬声器；`AudioWorklet` 上行、`AudioContext` 按帧采样率播放。
- **远程网关**：`node:http` + `ws` 自建网关，默认端口 `17862`、只监听回环；Tailscale 绑定需显式开启。支持一次性配对令牌 + 长期设备令牌（仅存 SHA-256、可即时吊销）、认证失败限流、握手快照、重连字幕补发、下行背压与丢帧规则、每连接静音与上行音源仲裁。
- **原生 Android 客户端**：Kotlin + Jetpack Compose；扫码配对或粘贴配对内容/访问令牌，兑换后的设备令牌存入 Android Keystore；支持通话、实时字幕、提问/审批、凭据录入、音频焦点（延迟授予、有界重试、回前台恢复）、蓝牙路由与首播门控、按路由常数上限的播放增益，以及 `client-diagnostics` 诊断上报。
- **技术文档**：公开的 [`docs/client-protocol.md`](./docs/client-protocol.md) 协议契约、[`docs/architecture.md`](./docs/architecture.md) 架构说明与 [`docs/DETAIL.md`](./docs/DETAIL.md) 功能说明。

### 已知限制

- 实时字幕只在 Host 内存保留最近 50 条，不落盘、不重放；完整文本以本地通话记录为准。
- 审批卡片的完整工具参数依赖 Host 回查 `tool/call` 事件；事件不可用或尚未到达时该部分可能为空。
- 无活动通话或请求不属于当前目标会话时，插件面板不显示该请求的待处理卡片。
- 桌面本地音频仅限运行 DSH 的本机浏览器回环入口，依赖浏览器麦克风权限与 AudioWorklet / AudioContext；远程浏览器入口不在首版范围。
- 语音可用性以 MOSS 账号为准；部分输出参数需在服务端允许的闭区间内设置，音色校验需在通话连接状态下进行，试听需已配置 MOSS API Key。
- Android 的“当前目标”仅能从待处理交互的 `sessionId` 推断；凭据提醒的“忽略”只在本次通话内本地隐藏。无头模拟器的 AudioTrack 不推进播放头，播放回执、音频焦点、蓝牙路由、SCO 与首播门控等需真机验证。
- Android 每帧 `sampleRate` 接受 4000–192000 Hz，超出范围或畸形的音频会使该 run 不再发送 `playedRun`。
- Android APK 目前为自签 debug 构建（`release` 默认复用 debug 签名），不上架应用商店，仅供自测/侧载；`lint` 未作为构建门禁，`security-crypto` 已被上游标记弃用但仍用于 Keystore 加密存储。
- 与旧插件 `dsh-moss-live`、`dsh-realtime-assistant` 不兼容，也不读写其数据；数据目录为 `~/.dsh/moss-concertante/`。
- 云摘要需显式同意；未同意时使用固定模板降级。MOSS-Live 服务端能力以官方文档与 MOSS 账号实际可用范围为准，本插件不保证所有音色、输出格式或服务端功能均可用。
