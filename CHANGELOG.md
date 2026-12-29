# 更新记录

## v0.0.3 — 2026-12-29

### 新增与变更

- **只读语音状态流 v1**：新增进程内 Cordis 服务 `mossConcertanteVoice`、仅限 owner 的 `GET /api/moss-concertante/events` 与需设备令牌鉴权的网关 `GET /events`（SSE）；15 秒心跳、每连接有界队列 64（溢出补最新快照）、设备令牌周期重验与吊销即关；不改变通话、音频与既有端点。
- **语音直供工具**：设置页新增「语音直供工具」卡片，可勾选 DSH 自带、插件与 MCP 的工具供 MOSS 直接调用（总开关默认关闭）；常见写入、执行与审批类工具被内置排除表硬性排除，其余按风险提示、可自行勾选；专用 Agent 懒创建，独立执行器按 Agent 串行、带总超时与参数政策、先脱敏后截断、诊断仅记元数据；MOSS 的 128 个工具上限中 8 个为语音控制工具，直供最多 120 个；带内置排除、已评审清单与「新出现」标记。
- **通知入口 `concertante_backend_announce`**：白名单会话可调用该 DSH 工具让 MOSS 口播；带就绪闸门、脱敏、截断、限流、按会话去重、独立队列持久化（rename 对 EPERM/EACCES/EBUSY 有界重试）、通话中即时口播或补播，以及损坏隔离与毒记录逐出。
- **前台任务取消/更新工具**：新增 `concertante_voice_task_cancel`（取消即时生效；最多等待 3 秒确认到 `cancelled` 才返回“已取消”，超时或未确认时返回“正在停止”；3 秒内若任务以 completed/failed 收尾则返回对应终态文案）与 `concertante_voice_task_update`（补充说明经专用来源类型送入正在进行的那一轮，没有开着的轮则拒绝，排队中的任务并入目标）；工具统一为 `concertante_` 前缀（前台 8 个 `concertante_voice_*`、后台 4 个 `concertante_backend_*`）。
- **派发承诺看门狗**：助手说完“要派/已派”后 10 秒内没有委派动作时，经不绑定委派的口播通道推一条提示；只认权威 `final`，过去式/疑问句不误判，同一承诺只提醒一次、两次至少间隔 30 秒、无每通电话上限。新增用户字幕“补充”维度与默认关闭的动词粗筛；过去式/完成体归 claim，宽泛承诺需同句带后端意图；本轮此前已有工具调用、或承诺后出现工具调用则视为已处理，件数只认任务单位。
- **LLM 审核**：看门狗复核与播报前过滤均为 off/shadow/on（默认 off），可选 MOSS 文本模型或 DSH 辅助模型（默认 moss）；看门狗复核限制为 6000 ms / 1536 tokens、每通 12 次、连续 3 次失败熔断并带 verdict 缓存，模型只给 `remind` / `reasonCode` / `factLine`，提示词、审核输入与模型原文不进对话、不被播报；通过校验的 `factLine` 随提醒播报，摘要经接地校验后用于播报；播报前过滤超过 2000 码点才允许摘要到 ≤1800 码点并由代码追加指路句，去重须代码确认，数字/字符/书名号接地，`final` 永不 drop；DSH 辅助模型经可选 peer 与 `moss-voice-review` 槽位懒加载、云同意 fail closed；任何失败回退确定性规则路径。
- **MOSS 文本模型预检**：新增只读端点 `mossLlm.preflight` / `mossLlm.status` 与设置页“文本模型连接测试”按钮；启动时不发自动请求，不改变语音链路行为。
- **语音新建会话权限**：新增 `sessionCreatePermission` 设置（`auto` / `workspace-write` / `default`，默认 `auto`）；仅在白名单写入成功且写后中止检查通过后，对刚创建的那个会话调用 `permissionPresets.setPreset`，失败/中止路径不碰权限。
- **任务取消/更新的标识解析与注入守卫**：接受 `delegationId` 别名并解析为真实 `taskId`（多条时非墓碑优先、`updatedAt` 最新、并列不猜，白名单外 fail-closed）；未找到、终态或 ambiguous 时回传最多 3 条可见活动任务的真实 `taskId`（整段 ≤600 码点）；steer 前做实时校验、steer 后复查，取消已请求或收尾中直接拒绝；补充说明在路由前先脱敏，失败或为空则拒发。
- **工作区 v3 适配与显示名**：Workspace 目录改经 `workspaceRegistry.environments.mainDirectory` 读取，v3 记录归属只看 `sessionIds`；仅带非空 path 的旧形状保留 cwd 相等回退，并双形状兼容旧记录；显示名回退链统一清洗、永不为空；派生工作区只含可见会话拥有的工作区。
- **播报内容级去重**：按 `delegationId` + `final|progress` + 规范化文本，任务生命周期内只播一次（内存、24 小时不活跃 TTL、4096 LRU）；按 `eventId` 区分重试/重放与被抑制帧，豁免“任务已创建”回执、提问、审批与无绑定播报；审批通知不合并。
- **长回执指路**：最终回执超过 2000 码点时尾部改为指路提示（完整结果在目标会话里），`task.result` 保留全文。
- **撤回未认领的补充说明**：执行器记录已 steer 的消息 id；取消时、任务任何终态收尾时及新任务 prompt 之前，用 `updateQueue` 按 id 定向移除，只撤回本插件自己的补充，删不掉或无法证明已清则 fail closed（`ambiguous` + 门禁）；mock 的 `sessions.cancel` 改为 `keepInbox` 语义。
- **待答问题与拒绝反馈**：问题/审批播报末尾追加问题 id，任务视图（`pendingInteractions`）暴露待答问题与选项；语音代答填错 id / requestId / 选项值时，拒绝反馈列出可用问题 id 与选项并限制长度；审批请求 id 同样暴露；任务视图与拒绝反馈新增输出预算，超大 payload 不再撑爆工具输出；列表模式只给同会话最新 active 任务挂待答信息。

### 修复

- **勾选直供工具导致设置页空白**：行内 `onChange` 在 `setDraft` updater 中延迟读取 `event.currentTarget.checked`，React 事件结束后为 null 导致渲染抛错；改为回调内同步取值并抽成纯工厂 `createToolToggleHandler`；交互应答卡的自定义回答输入框同类问题改为 `createCustomAnswerHandler`。
- **直供工具列表与来源分组**：直供工具列表按分组折叠（默认折叠、组头显示“组名 · 已勾选 N / 共 M”、展开后超 10 行再截断、顶部“展开全部 / 全部折叠”）；专用 Agent 的服务访问改为 `readService`（`ctx.get` 优先 + try/catch 属性回退），不把 `agentPresets` 加入 `inject` 硬依赖，旧 DSH 上降级为“目录未就绪”；未知来源工具按名称第一个 `_` 前的段（≥2 字符）分组，并标注“按名称前缀推测”。
- **设置页排版与文案**：「语音新建会话的权限」与「LLM 审核」两张卡片移到设置页最底部；`llmReview` 文案去掉“武装/影子”等术语，“影子模式”改为“试运行”，并补测试守卫防止术语回流。

### 文档与安装

- **预构建分支安装**：README 新增从 `prebuilt` 分支直接安装的方式（`https://github.com/Charles-MCH/dsh-moss-concertante.git#prebuilt`），该分支只含运行时文件与文档、无需克隆后本地构建，更新时重新添加同一地址即可；main 仍只含源码，`prebuilt` 由 `node scripts/release-prebuilt.mjs` 从 main 生成、请勿手改。保留从源码构建的步骤。
- **文档同步**：新增/更新 [`docs/direct-tools.md`](./docs/direct-tools.md)、[`docs/voice-status.md`](./docs/voice-status.md)、[`docs/voice-status-interfaces.md`](./docs/voice-status-interfaces.md)，并同步 `docs/architecture.md`、`docs/DETAIL.md`、`docs/client-protocol.md` 与中英文案；README 补充 LLM 审核、语音直供工具与只读语音状态流说明，修正 Windows 探针依赖说明与“同一局域网”表述。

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
