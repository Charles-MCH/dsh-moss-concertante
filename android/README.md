# MOSS 协奏原生 Android 客户端（dsh-moss-concertante）

原生 Kotlin + Jetpack Compose 的远程通话客户端，对接仓库根目录 [`docs/client-protocol.md`](../docs/client-protocol.md) 定义的 `moss-concertante.v1` 网关（`dsh-moss-concertante` 插件自有的 `node:http` + `ws` 服务器）。不使用 WebView / Capacitor；音频采集、播放、WebSocket、前台服务均为 Android 原生实现。

- 版本：`versionName 0.0.1`（`versionCode 1`）；插件与 Android 客户端版本号统一。
- 包名 / applicationId：`com.mossconcertante`；debug 与 release 都自签，不上架应用商店。
- `minSdk 26`（Android 8.0）、`targetSdk 35`、`compileSdk 35`。
- Kotlin 2.0.21、AGP 8.7.3、Gradle 8.11.1（wrapper）、Compose BOM 2024.12.01（Material3）。
- 依赖：AndroidX Core / AppCompat / Activity Compose / Lifecycle / ViewModel、Coroutines、OkHttp 4.12（WebSocket + REST）、Security-Crypto（`EncryptedSharedPreferences`，Android Keystore AES-256-GCM/SIV）、Compose Material3、ZXing Android Embedded 4.3.0（离线二维码扫描，内置 ZXing core，不依赖 Google Play services / ML Kit）、JUnit（仅 JVM 单测）。

---

## 1. 目录结构

```
android/
├─ README.md
├─ settings.gradle.kts / build.gradle.kts / gradle.properties / .gitignore
├─ gradlew / gradlew.bat / gradle/wrapper/{gradle-wrapper.jar,gradle-wrapper.properties}
└─ app/
   ├─ build.gradle.kts / proguard-rules.pro
   └─ src/
      ├─ main/
      │  ├─ AndroidManifest.xml
      │  ├─ res/（strings、主题、图标、network_security_config、data_extraction_rules、扫码布局）
      │  └─ java/com/mossconcertante/
      │     ├─ MossApplication.kt / MainActivity.kt
      │     ├─ call/       CallRuntime（可观察 UI 状态）、CallSession（通话编排）、CallStartCoordinator/Policy、
      │     │              HangupCoordinator（挂断请求与本地清理）、HostStopGate（上一通挂断与新通话的串行门）、
      │     │              RemoteCallEndPolicy、CallStartPolicy 等
      │     ├─ audio/      CaptureEngine（采集生命周期/平滑切换）、AudioCapture、MicRouteManager/Controller（麦克风
      │     │              选择与 SCO 路由）、AndroidAudioTrackFactory、PlaybackEngine（播放/回执）、RunLedger 所在协议层、
      │     │              CallAudioPathPolicy（路由 usage 与常数增益）、AudioFocusStateMachine/RetryPolicy/UsagePolicy、
      │     │              PlaybackStartGate（蓝牙首播门控）、HeadsetPlaybackUsageSetting（耳机播放流类型开关）、
      │     │              PlaybackOutputRoute、CaptureDiagnostics、PlaybackDiagnostics、InternalRebuild、ScoBandwidthProbe 等
      │     ├─ data/       SecureSettings（Keystore 加密存储）、PairingConfig、PairingRedeem（配对兑换）
      │     ├─ net/        MossApi（REST）、MossWebSocket（WS/认证/重连/心跳）、UplinkPipeline（时间预算上行队列与预滚）、
      │     │              ConnectionClassifier/Generations、ClientDiagnosticsReporter、PcmTap、Backoff 等
      │     ├─ protocol/   Protocol（v1 帧编解码）、ClientDiagnostics（诊断帧模型）、InteractionModels、RunLedger、
      │     │              PairingPayload、HostAddress、MuteSyncPolicy、Backoff、CredentialReminderStore、InteractionModels 等
      │     ├─ service/    CallService（前台服务、通知、WakeLock）
      │     └─ ui/         MossApp、MossViewModel、Dialogs、InteractionCards、CredentialReminderCard、MicSelector、
      │                    PairingActions、PortraitCaptureActivity、MossTheme
      └─ test/java/com/mossconcertante/   纯 JVM 单元测试（协议/回执/音频策略/路由/诊断/编排）
```

---

## 2. 构建环境与命令

前置：

- JDK 17–21（Gradle 8.11.1 的运行 JDK；推荐 JDK 21）。系统只装了 JDK 27 时请设置 `JAVA_HOME` 指向 JDK 17/21；Gradle 8.x 不支持以 JDK 27 运行。
- Android SDK：`platforms;android-35` 与 `build-tools;35.0.0`（`sdkmanager` 或 Android Studio 安装）。
- 设置 `ANDROID_HOME`（或 `ANDROID_SDK_ROOT`），或在 `android/local.properties` 写 `sdk.dir=C\:\\path\\to\\Android\\Sdk`（该文件被 `.gitignore` 忽略，不要提交）。

命令（在 `android/` 目录执行；Windows 用 `gradlew.bat`）：

```powershell
$env:JAVA_HOME = "C:\path\to\jdk-21"
$env:ANDROID_HOME = "C:\Users\<you>\AppData\Local\Android\Sdk"

.\gradlew.bat --no-daemon assembleDebug        # 产出 app/build/outputs/apk/debug/app-debug.apk
.\gradlew.bat --no-daemon testDebugUnitTest    # JVM 单元测试
.\gradlew.bat --no-daemon assembleRelease      # 可选：自签 release（默认复用 debug 签名）
```

Linux / macOS：`./gradlew assembleDebug`（`gradlew` 已带可执行位；如 checkout 丢失权限可 `chmod +x gradlew`）。

构建配置说明：

- `gradle/wrapper/gradle-wrapper.properties` 指向 Gradle 8.11.1（Gradle 8.x），并设置 `networkTimeout=120000`、`retries=3`，便于首次下载。
- 依赖仓库为 `google()`、`mavenCentral()`、`gradlePluginPortal()`（官方仓库）。如网络访问缓慢，可在本机 `~/.gradle/init.gradle.kts` 追加镜像，无需改动本工程。
- `local.properties`、`.gradle/`、`app/build/`、`*.jks`、`keystore.properties`、`*.apk` 均不入库。

### 自签 APK 与签名

- **debug**：`assembleDebug` 使用 Android 默认 debug keystore（首次构建自动生成在 `~/.android/debug.keystore`，alias `androiddebugkey`）。该 keystore 不随仓库分发；APK 可直接 `adb install -r` 侧载。
- **release**：`app/build.gradle.kts` 的 `release` buildType 目前 `signingConfig = debug`，因此 `assembleRelease` 也是自签 APK，仅用于侧载内测，不上架任何应用商店。正式分发时应自行生成长期 keystore（如 `keytool -genkeypair -keystore moss-release.jks -alias moss -keyalg RSA -keysize 4096 -validity 3650`），把 `signingConfig` 指向自己的配置；keystore 与口令不要提交到仓库。
- 未启用代码混淆（`isMinifyEnabled = false`）与资源收缩，便于审计。

### 已知构建项

- **release 签名**：`release` 仍复用本机 debug keystore，产物只是自签侧载内测包，不能作为正式发布或上架包。
- **lint 门禁未开启**：`app/build.gradle.kts` 中 `lint { abortOnError = false; checkReleaseBuilds = false }`。发布前建议另行执行 `lintDebug lintRelease` 并评审报告。
- **security-crypto 已弃用**：`androidx.security:security-crypto:1.1.0-alpha06` 的 `EncryptedSharedPreferences`/`MasterKey` 已被上游标记弃用（官方建议迁移到直接使用 Android Keystore 的 AES-GCM 封装 + DataStore/自有持久化）。当前仍在 Keystore 主密钥保护下加密存储令牌（见 §7），**没有**降级为明文落盘；后续迁移需保留 `moss_concertante_secure` 的失效回退与迁移策略。

安装：

```powershell
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
adb shell am start -n com.mossconcertante/.MainActivity
```

---

## 3. 配对与连接

1. **Tailscale**：Host 电脑与手机登录同一 tailnet，均在线。网关只应绑定 Tailscale 地址（`100.x.y.z` 或 Tailscale IPv6），不暴露公网/局域网；明文 `ws://` 只在 WireGuard 隧道内使用。
2. **Host 桌面插件设置**：启用远程访问网关，显式开启 Tailscale 绑定并填写本机 Tailscale IP，端口默认 `17862`（如改端口，手机地址同步修改）。如配置了源地址白名单，请把手机 Tailscale IP 加入。设置修改后需重载插件或重启 DSH。
3. **生成配对二维码（推荐）**：Host 桌面设置页「远程访问令牌」卡片点「生成配对二维码」：Host 通过 owner-only RPC `pairing.qrcode` 新建一个**一次性配对令牌**（`kind:'pairing'`，默认备注 `pairing-YYYY-MM-DD`，默认 15 分钟有效）并返回 v1 配对内容 `{"v":1,"host":"ws://100.x.y.z:17862","token":"mlg_…","label":"…"}`；设置页用内置纯 JS QR 编码器（`client/qrcode.ts`，无 CDN）渲染二维码，同时提供复制配对内容的剪贴板备用。明文只在弹窗内一次性显示（60 秒自动清除；关闭或重新生成即按配对 `record.id` 吊销该配对令牌）；Host 只存哈希。Host 优先把**实际绑定的 Tailscale 监听地址**写入 `host`；若只绑定了回环或网关未运行，设置页会给出明确警告（此时手机无法经 Tailscale 直连）。
4. **手机扫码配对**：Android 连接设置页（主屏卡片或右上角齿轮对话框）点「扫码配对」（Scan to pair）：首次会请求 `CAMERA` 运行时权限，随后打开竖屏 ZXing 扫描界面（离线、仅扫二维码）。识别后 `PairingPayload.parse` 校验：必须为 v1 JSON、`host` 为显式 `ws://`/`wss://` 且通过 `HostAddress` 规则（明文仅 Tailscale 私网或回环，禁止 userinfo/查询/片段/其它路径）、`token` 通过 `TokenRules`。解析成功后应用**立即**用该配对令牌调用 `POST /pairing/redeem`（`Authorization: Bearer <配对令牌>`，可选 `label` 来自配对内容）；仅当返回 `200`、`ok===true`、`record.kind==="device"`、新 `token` 校验通过且不同于原配对令牌时，才把 **Host 地址 + 长期设备令牌** 写入 Android Keystore 加密存储。**配对令牌从不落盘**（即使兑换失败也不保存）；兑换失败不会覆盖已经可用的旧配置。成功后界面提示“已配对并兑换设备令牌……不会自动连接。需要通话时点击下方‘开始通话’”。
5. **粘贴配对内容 / 访问令牌**：无相机、拒绝相机权限或扫码不可用时，点「粘贴访问令牌」读取剪贴板（仅用户点击时读取，不写日志）：
   - 若剪贴板是**完整配对内容**（含 `host` 与配对令牌）：与扫码相同，自动 `POST /pairing/redeem` 兑换并保存 Host 地址 + 设备令牌。
   - 若剪贴板只是 `mlg_…` **设备令牌**（纯令牌）：按设备令牌直接保存到已填写的 Host 地址；若尚无有效 Host 地址会提示先填写地址。此路径不调用兑换端点。
   - 也可直接手动输入 Host 地址（`ws://100.x.y.z:17862`，也接受 `100.x.y.z:17862`、`http(s)://`、`wss://`）与访问令牌（密码字段）。
6. **Host 侧吊销 / 重新配对**：设备令牌可在设置页的令牌列表按条吊销，吊销即时断开已连接客户端；配对令牌兑换后已消费的记录默认从列表隐藏（`tokens.list` 默认只返回活跃记录）。设备令牌被吊销后手机下次 HTTP/WS 请求会得 `401`/`4401`，应用提示重新生成配对二维码并扫码，不会自动重试。旧配对令牌失效或已使用时显示“配对令牌已过期或已使用，请重新扫码。”；`400`、网络错误等不会消费令牌（网络错误提示检查网络后重试）。

本机回环调试（可选）：`adb reverse tcp:17862 tcp:17862` 后，手机填 `ws://127.0.0.1:17862` 可连到电脑回环端口；回环也在明文白名单内。桌面网关的 Tailscale 绑定仍应保持默认关闭，除非确实需要手机直连。

### 权限与前台服务

清单权限（见 `app/src/main/AndroidManifest.xml`）：

- 网络：`INTERNET`、`ACCESS_NETWORK_STATE`。
- 采集与路由：`RECORD_AUDIO`（运行时）、`MODIFY_AUDIO_SETTINGS`；`BLUETOOTH`（`maxSdkVersion=30`）与 `BLUETOOTH_CONNECT`（Android 12+ 运行时，仅在麦克风选择器选择蓝牙耳机时请求；拒绝时隐藏蓝牙输入，自动回退到机身/有线/USB 麦克风）。
- 扫码：`CAMERA`（仅在点击「扫码配对」时请求；拒绝后走粘贴/手动）。
- 通话：`WAKE_LOCK`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MICROPHONE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`POST_NOTIFICATIONS`（Android 13+ 运行时）。
- 可选硬件 `uses-feature`：麦克风、蓝牙、相机、自动对焦均为 `required="false"`。

服务声明：

```xml
<service
    android:name=".service.CallService"
    android:exported="false"
    android:foregroundServiceType="microphone|mediaPlayback"
    android:stopWithTask="false" />
```

| 版本 | 行为 |
| --- | --- |
| Android 8.0–10（API 26–29） | 普通前台服务；`startForeground(id, notification)`；运行时仅 `RECORD_AUDIO`。 |
| Android 11–13（API 30–33） | 普通前台服务 + 麦克风运行时权限：`startForeground(id, notification)` 走清单中的 `microphone|mediaPlayback` 类型；Android 12+ 只能从可见 Activity 的用户点击启动；Android 13+ 增加 `POST_NOTIFICATIONS` 运行时请求。 |
| Android 14–15（API 34–35） | 清单声明 `FOREGROUND_SERVICE_MICROPHONE` 与 `FOREGROUND_SERVICE_MEDIA_PLAYBACK`，调用 `startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)`；`microphone` 属于 while-in-use 类型，只能由可见 Activity 中用户点击「开始通话」后启动，且必须先持有 `RECORD_AUDIO`。 |

应用**不会**在开机、后台或被杀后自动重启采集：`onStartCommand` 返回 `START_NOT_STICKY`，null intent 直接 `stopSelf()`；每次采集都必须由用户重新点击开始并重新通过权限检查。

前台服务细节：

- 常驻通知（渠道 `moss_call`，低重要性/静音）显示连接/通话状态、静音与待处理交互数量，最多 3 个操作：静音/取消静音、打断、挂断；点击通知回到 `MainActivity`。通知**不含**令牌、转写或审批内容。
- 通话期间持有 `PARTIAL_WAKE_LOCK`（tag `MossConcertante:call`）；挂断/服务销毁即释放。
- 通知操作通过不可变 `PendingIntent`（`FLAG_IMMUTABLE`）投递到已运行的服务。
- 应用**不**在后台自动开始采集；`Android 12+` 的限制与 Android 14+ 的前台服务类型要求以系统行为为准。
- 应用内提供「电池优化设置」「应用详情」入口。

### 开始通话的握手顺序

点「开始通话」后（连接设置只保存配置，不自动连接）：

1. 应用校验 Host 地址与令牌（地址规则见 §5.1），把地址与令牌写入 Keystore 加密存储（令牌留空时沿用已保存的令牌）。
2. 系统请求 `RECORD_AUDIO`；Android 13+ 同时请求 `POST_NOTIFICATIONS`。任一被拒绝都不会启动采集（界面提示并可跳到应用设置）。
3. 启动 `microphone|mediaPlayback` 类型前台服务 → 常驻通知 → 打开 WS `GET /audio`（`Authorization: Bearer <设备令牌>` + `Sec-WebSocket-Protocol: moss-concertante.v1`）→ 接收 `state`、转写补发、pending `interaction`、pending `credential-request` 快照。
4. 首次 `onOpen` 触发 `POST /control/call.start`（`{}`；最多 3 次尝试，瞬态失败间隔 600 ms / 1200 ms，读超时 75 s；新通话前会等待上一通显式挂断的 `call.stop` 在途请求落定，最多 3.5 s）。**只有返回 2xx 且 `state ∈ {connecting, attached, paused, reconnecting}` 时才启动本地采集与播放**；`idle`/`error`/`offline`/未知状态、`404`/`405`/`501`、缺少 Host 端口、`502` 等按终态错误处理并提示，不会静默退化为“只有麦克风”。
5. 后续重连只复用已启动的本地会话（采集/播放继续，WS 传输自动重连），不会再次触发 `call.start`。

### OEM 省电提示（应用内也有说明卡片）

- 首次使用请允许通知权限，并在系统「电池优化」中把 MOSS 协奏设为「不限制」/加入白名单。
- 小米：设置→应用设置→MOSS 协奏→省电策略→无限制；并在最近任务锁定。华为/荣耀：应用启动管理→MOSS 协奏→手动管理（允许自启动/关联启动/后台活动）。OPPO/一加/realme、vivo/iQOO 等：允许后台高耗电 / 自启动 / 锁定后台。
- 应用内「电池优化设置」「应用详情」按钮会跳到系统对应页面；部分厂商没有标准入口时请手动在设置中查找。
- 即便有前台服务，部分 OEM 仍可能在极端省电模式下杀进程；此时通知会消失，重新打开应用并连接即可。

---

## 4. 界面功能

**连接设置 / 主屏（未通话时）**

- Host 地址输入（`ws://100.x.y.z:17862` 等）、访问令牌密码字段（保存后永久不回显，仅显示“已保存（加密）”；留空表示保持不变）、开始通话按钮、清除已保存令牌、状态与错误提示。
- **麦克风设备**：`MicSelector` 列出可选输入（自动 / 蓝牙 / 有线 / USB / 机身麦等），选择持久化；通话中切换会立即重建采集（见 §6.1）。未授予 `BLUETOOTH_CONNECT` 时蓝牙输入不可选，并提供授权入口。
- **扫码配对**：令牌字段下方「扫码配对」（相机权限 → 竖屏 ZXing 扫描）与「粘贴访问令牌」（读取 Host 复制的配对内容或 `mlg_…` 令牌）两个按钮；完整配对内容自动兑换为设备令牌，纯令牌直接保存。设置对话框（齿轮）内也提供相同按钮（通话中禁用）。
- 安全边界说明、OEM 省电说明、权限被拒后的“打开应用设置”入口。
- 存储不可用时显示警告：令牌只留内存，不写明文磁盘。

**通话页（前台服务运行期间）**

- 状态头：传输阶段（连接中 / 已连接 / 等待快照 / 重连中第 n 次与倒计时）、`state` 通话状态（idle/connecting/attached/paused/reconnecting/offline/error 中文映射）、当前目标、静音与正在播放标记、回执统计（`played` / `playedRun` 次数、最近打断已播毫秒）。
- “当前目标”：协议 v1 的 `state` 帧不含目标/会话名，网关也不下发。客户端仅当存在待处理交互时显示该交互的 `sessionId`，否则显示“未推送”并说明原因（见 §8）。
- 实时字幕：`transcript` 帧按 `(role, turn)` 原地替换（有 `turn` 时），否则按 `(role,text,at)` 去重后追加；用户/助手气泡 + 时间；仅内存（上限 400 条），不重放、不持久化；重连时保留已收到的内存字幕，并按快照去重合并。
- 待答交互卡片（按 `requestId` **upsert**：同一 `requestId` 的再次推送/快照会原地更新 payload 与 intent，不追加重复卡片、保留卡片顺序与提交中/错误状态）：
  - **提问**：按 `payload.questions` 原始 schema 渲染 `header/question/detail`、选项 `label/description`；单选（RadioButton）或多选（`multiSelect`，Checkbox），以及可选/必填的自定义补充文本。至少每题有选择或非空自定义文本时「提交回答」才可用；`selected` 按原选项顺序输出，`custom` 原样转发不 trim。提交 `POST /interactions/:id/answer`，显式 `kind:"question"`。
  - **审批**：显示原始工具名（`req.toolName` 或 `payload.toolName`）、`callId`、`displayReason`/`reason`、参数/详情摘要（原始载荷中 `args/arguments/parameters/input/params/command/summary/details`，没有时展示其余原始字段）以及可展开的原始载荷；只有明确的「批准一次」（`allowed-once`）与「拒绝」（`rejected`）两个按钮，无默认选中、无自动批准；字幕/语音/回执永不触发审批。
  - **意图审批（CUA 应用访问 / plan-review）**：当 `req.intent` 存在（`kind` 仍为 `"approval"`，可选 `intent.kind="approval"|"plan-review"`、`approve/reject` 标签、`remember?{approve,reject}`、`subject?`、`display?`、`valid?`）时，卡片标题显示“意图审批请求”/“计划审阅请求”，展示 `subject`/`display`/Host 标签以及 `valid=false` 的提示，并只渲染**固定按钮**：「批准」/「拒绝」，若 `intent.remember` 非空再显示「批准并记住」/「拒绝并记住」。按钮发送 `{kind:"approval", outcome:"allowed-once"|"rejected", remember?:true}`，由 Host 映射回原始 intent 标签；**绝不把原始 `questions` 的选项/自定义文本作为 question 答案发送**。`remember` 仅在记住类按钮时携带。
  - 提交成功（200）→ 立即移除卡片；`interactionResolved` 推送 → 立即关闭对应卡片并记住已解决，之后到达的快照/推送不会复活它；`409 interaction-not-pending` → 关闭卡片、提示并刷新 `GET /interactions`（不重试、不二次生效），并记入本地 resolved 集合（本次通话内不复活）；其它错误在卡片内显示，允许重试；401/403 → 停止服务并提示更新令牌/检查 Tailscale 与白名单。
- 凭据录入提醒卡片（`credential-request`，按 `requestId`/`ref` 去重；重连快照回放合并到同一列表）：
  - 显示清洗后的 `ref`、`reason`（解析时已截断 ≤500，UI 再防御性截断）与可选的 `caller.sessionId`（仅审计展示）。
  - 「去录入」→ 内联表单：`ref` 只读 + `value` 密码字段（≤8192、非空非纯空白、**支持多行 PEM/私钥**，换行原样保留），「保存到 Host」复用 `POST /credentials {ref, value}`（不携带 `allowBackendModelRead`，与桌面提醒卡一致）；请求期间防重入，无论成败 `finally` 清空 `value`；成功 → 卡片立即消失并记入本会话 settled；失败 → 卡片内显示脱敏错误，可重试。
  - 「忽略」→ 仅本机本次通话内隐藏（网关无 HTTP 忽略端点，`credentials.dismissRequest` 仅桌面 RPC），Host 提醒不被清除；同一 `requestId` 的后续重播/重推不会复活，新 `requestId` 或新通话会再次提醒。
  - `credentialRequestResolved{requestId, ref}` → 立即移除匹配卡片并记入 settled，快照/迟到重播不复活。
  - 多条提醒在通话列表顶部堆叠展示并显示条数，新提醒到达自动滚到顶部。
- 顶部锁形图标 → **录入凭据**：`ref`（前端校验 `^[A-Za-z_][A-Za-z0-9_]*$`、≤128）、`value` 密码字段（≤8192，非空非纯空白，**多行输入**支持 PEM/私钥，不 trim、换行原样发送）、`allowBackendModelRead` 开关默认关闭。开启开关必须先经过单独的高风险确认对话框（说明明文可能进入模型上下文/会话日志/提供方日志）；关闭时请求体**不携带** `allowBackendModelRead` 字段，开启时为 `true`。提交 `POST /credentials`；无论成功失败，`value` 都在 `finally` 中从 Compose 状态清除；成功仅显示 `已保存：REF（configured=true）`，从不回显值/不写日志。
- 底部控制：静音/取消静音、打断、挂断。
  - **静音（本机）**：只走 WS `mute` 帧，**没有 HTTP 回退**（`POST /control/mute` 是 Host 的全局静音层，会让电脑也静音，绝不能由手机本机静音触发）。本地显式静音标志由 `MuteSyncPolicy` 维护：每次连接打开时，只有本地处于静音才重新发送 `{"type":"mute","muted":true}`（`muted:false` 绝不在 open 时发送，只在用户本地取消静音时发送）；Host 通过本连接的 `state{explicitMuted, muted, globalMuted}` 确认。`state.explicitMuted` 权威于本机显式位；本地显式静音或 Host 报告本连接有效静音（含全局层）时，本地上行闸门关闭，但 UI 的显式开关保持本地值。本地 toggle 未被匹配的 `state` 确认前（pending），不匹配的旧 `state` 被忽略，避免旧快照把本地静音误关。新会话从未静音开始。
  - **打断**：首选用 WS `interrupt` 帧（带真实 `playedMs/runId/turnId`，见 §6.2）；WS 不可用时回退 `POST /control/interrupt`（不能携带 `playedMs`），成功后提示。
  - **挂断**：结束整通共享 Host 通话，见下节。
- 顶部齿轮 → 连接设置对话框（通话中可查看麦克风/诊断，连接配置修改需等空闲；保存即校验并加密存储）。
- 加密存储写入失败（`SecureSettings.save`/`clearToken` 同步 `commit()` 失败或抛异常）时立即把 `storageAvailable` 置 false 并刷新界面：设置页显示“Android Keystore 加密存储不可用（仅内存）”，不静默吞掉写失败。
- 诊断：通话页有可折叠的音频诊断与“完整诊断”对话框（仅计数/状态/枚举，无音频内容或令牌）；完整诊断内可复制/导出诊断 JSON（`buildDiagnosticsExportText`），并可显式开启会话内本地 PCM tap（应用私有、默认关）与诊断对照用的耳机播放流类型开关。

### 挂断语义

- **用户显式挂断**（应用内“挂断”按钮、通知“挂断”动作）：先 best-effort 发送 `POST /control/call.stop {"stopHost": true, "expectedEpoch": <当前 callEpoch>}`（epoch 未知时省略；单次 `call.stop` 含重试共用一个 2.5 s 总预算，外层另有 3 s `withTimeoutOrNull` 兜底；请求在独立 IO scope 上运行，不被本地清理取消），并且**无论请求成功、失败还是超时都立即执行本地清理**（停止采集/播放、释放音频焦点、关闭 WS、停止前台服务）。
- 若请求未能确认 Host 已结束（HTTP 错误、网络失败、超时、`stopped:false` 或 `epoch-mismatch`），界面显示可见提示：“Host 通话可能仍在继续，请在桌面端挂断”（跨服务停止保留到下一次会话开始）。随后若收到终态 `state`（`idle`/`offline`）仍会按远端结束清理并消除提示。
- 致命错误、令牌失效、网络中断/重连、进程被杀或系统销毁服务**绝不**自动发送 `stopHost:true`；这些情况只做本地清理，避免一部手机的网络故障误杀共享通话。
- **PC / 另一端挂断**：桌面 RPC `call.stop` → Host 变 `idle` 并广播 `state`；Android 在已观察到 live 状态（`connecting`/`attached`/`paused`/`reconnecting`）之后收到**终态** `state ∈ {idle, offline}` 才执行本地清理（不再调用 `call.stop`）。`error` 与 `reconnecting` 不是远端挂断；`call.start` 之前快照里的初始 `idle` 不当作挂断。
- 新一次 `call.start` 前会等待上一通显式挂断的在途 `call.stop` 落定（`HostStopGate`，默认 3.5 s = 外层 3 s + 500 ms 余量），避免旧挂断误杀新通话；Host 侧另以 `expectedEpoch` 拒绝迟到挂断。

`FLAG_SECURE` 已开启：令牌、凭据、字幕与审批内容不会出现在截图、录屏或最近任务缩略图中。

---

## 5. 协议对照（`docs/client-protocol.md` v1）

### 5.1 认证与握手

- 地址解析 `HostAddress.parse`：接受裸 `100.x:17862`、`ws://`、`wss://`、`http://`、`https://`、可选尾部 `/` 或 `/audio`；拒绝查询串、片段、userinfo、非 `/audio` 路径，令牌永不进入 URL。地址写入存储时规范化为 `ws(s)://<host>:<port>/audio`。
- `MossWebSocket` 请求：`ws(s)://host:port/audio`，`Authorization: Bearer <设备令牌>`，`Sec-WebSocket-Protocol: moss-concertante.v1`。握手失败在 OkHttp 中表现为 `onFailure(..., response)`：`401`/`403`/`404`/`405`/其它 4xx 终止自动重试并给出中文原因；`503`/5xx/网络异常按退避重试。
- 建连后第一帧应为 `state`，随后是最近转写补发（最多 50 条）、每个 pending 交互一帧 `interaction`、每个仍 pending 的凭据提醒一帧 `credential-request`；`state` 到达即 `snapshotReceived=true`。快照与推送都走同一 `onFrame` 路径。凭据提醒在断线/重连开始时清空可见卡片，重连快照按 `requestId`/`ref` 合并；resolved/保存成功/本地忽略记入的 settled 集合跨重连保留（仅本次通话），因此已处理提醒不会被快照复活。
- 首次 `onOpen` 由 `CallStartCoordinator` 发起 `POST /control/call.start`（见 §3）；连接成功 ≠ 通话已建立。

### 5.2 下行帧（Host → Client）

| 帧 | 处理 |
| --- | --- |
| `state` | 替换通话状态；解析可选 `callEpoch`/`callId`/`recoverable`/`connectionId`/`muted`/`explicitMuted`/`globalMuted` 与 `uplink{selectedConnectionId,mode}`。`muted` 是本连接有效上行静音，`explicitMuted` 是本连接显式位（由 `MuteSyncPolicy` 对账）；`uplink` 用于显示“正在上行：本机 / 另一台设备 / 没有设备 / 等待首帧音频 / 未连接”。未知字符串按原文显示。 |
| `transcript{role,text,at,turn?}` | 有 `turn` 时按 `(role,turn)` 原地替换该气泡（草稿/定稿/修订共用；`at` 稳定）；没有 `turn` 时按 `(role,text,at)` 去重后追加。空 text 忽略；`at` 缺省 0 不显示时间。仅内存，不持久化、不重放。 |
| `audio{data,sampleRate,chunkId,runId,turnId,last,scopeEnd?,dropped?}` | 校验字段类型、非空 `runId`/`chunkId`、`sampleRate` 为正整数且 4000–192000；`data` 用 `java.util.Base64` 标准解码，要求非空、偶数长度；交给 `PlaybackEngine`/`RunLedger`。`last`/`scopeEnd` 出现时必须是布尔（否则 `Malformed`）；`scopeEnd:true` 表示本段音频已全部投递（非终态），run 所见块播完后即可发 `playedRun`；`dropped>0`（`audio` 帧上的可选字段解析较宽松，非法按 0）立即污染该 run，使其不发 `playedRun`。解析失败（可提取非空 `runId`）的畸形帧经 `PlaybackEngine.onMalformedAudio` 污染该 run。 |
| `audioEnd{runId}`（可带 `dropped`） | 交给 `RunLedger`：只有该 run 所有已接受块真实播完且未被污染/打断/放弃时才发 `playedRun`；`scopeEnd` 已触发过 `playedRun` 的 run，`audioEnd` 只静默关门、不重复发。若该 run 无任何已接受块且未被污染（例如全部被服务端背压丢弃），立即发 `playedRun`（此时无 `turnId` 可回显则省略）；被畸形/`dropped` 污染的 run 永不发 `playedRun`。`audioEnd.dropped>0` 污染该 run。 |
| `interaction{req}` | 按 `requestId` **upsert** 待答卡片：新 id 追加；已存在 id 原地替换 `request`（payload/intent 增量补全、`toolName`/`createdAt` 等更新），保持卡片顺序及 `submitting`/`error` 状态；已在本端解决/已收到 resolved 的 id 不再复活。`req` 为完整 `UiPendingInteraction`；可选 `req.intent` 由 `InteractionPayloads.parseIntent` 防御性解析（未知 kind/畸形字段忽略，不崩溃）。 |
| `interactionResolved{requestId}` | 关闭对应卡片并记入 bounded resolved 集合（LRU 256）。 |
| `credential-request{request:{...}}` | 通知 `{requestId, ref, reason, caller?, createdAt?, lastRequestedAt?, notifyCount?}`。解析与网关 `sanitizeCredentialNotice` 对齐：`requestId`/`ref` 去首尾空白，空/超限/非字符串或 `ref` 不符合凭据语法 → `Malformed` 丢弃；`reason` 非字符串按 `""`、截断 ≤500 UTF-16 码元（不拆代理对）；`caller` 各字段为非空字符串时截断 ≤200，空/非字符串丢弃；`createdAt`/`lastRequestedAt` 仅接受有限数字，`notifyCount` 为非负有限数字向下取整；未知额外字段忽略。按 `requestId` 原地更新、按 `ref` 去重（每 ref 一张卡）；已 resolved/保存成功/本地忽略的 `requestId` 本会话内不复活。上限 100 张、settled 512 个（LRU）。 |
| `credentialRequestResolved{requestId,ref}` | 移除 `requestId` 或 `ref` 匹配的卡片，并把被移除的 `requestId` 记入 settled（LRU 512），此后快照/迟到重播不复活。缺字段、空值、超限或非法 ref → `Malformed` 丢弃。 |
| `pong{t?}` | 清除未完成的应用层 ping 计时（OkHttp 协议层 ping/pong 由其 `pingInterval(10s)` 独立处理）。 |
| `error{code,message}` | `unauthorized` → 立即终止会话、标记令牌失效、停止服务且不重连；`audio-seq`/`audio-invalid`/`internal`/`bad-frame` 等 → 连接保持，界面提示条显示脱敏后的 code + message（≤120 字符）。 |
| 二进制帧 / 未知类型 / 非法 JSON | 二进制帧仅提示“不支持”；未知 `type` 忽略（向前兼容）；非法帧/字段缺失返回 `Malformed` 并提示，不崩溃、不断连。带 `runId` 的畸形 `audio` 帧额外交播放 ledger 污染该 run。 |

### 5.3 上行帧（Client → Host）

| 帧 | 实现要点 |
| --- | --- |
| `audio{type,seq,data}` | 16 kHz mono PCM16LE，固定 **640 字节 = 320 采样 = 20 ms**；`java.util.Base64.getEncoder()`（标准字母表、带 `=` 填充、无空白）。`seq` 每连接从 0 开始严格递增，**分配与 `ws.send` 在同一 `sendLock` 内完成**；重连在 `onOpen` 重置。发送由专用发送线程完成：实时队列按 **700 ms 时间预算**（满时淘汰最旧帧，`dropQueueOverflow`），未就绪/重连期间真实音频进入 **3000 ms 预滚环**，恢复后先回放预滚再继续实时流（不补零/不合成静音）；队列中超过 900 ms 的旧帧在出队时丢弃。连接就绪且本地未静音时采集的帧都会在采集时分配 `seq`，被丢弃的帧照常消耗 `seq`，让 Host 看到缺口；静音期间采集的帧不入队、不分配 `seq`；未就绪期间缓冲的帧在回放到新连接时才分配 `seq`。 |
| `played{runId,turnId,chunkId}` | 仅当该块最后一个 PCM 帧被 AudioTrack 播放头越过（`getPlaybackHeadPosition()` 32 位无符号回绕扩展为 64 位）后，由播放线程交给 ledger，再由 `sendReceipt(generation, …)` 发送；三个 id 原样回显。写入成功、入队、解码均不产生回执。 |
| `playedRun{runId,turnId?}` | 满足以下全部条件时发送：已收到 `scopeEnd:true` **或** `audioEnd`；该 run 已接受块都真实播完；未被用户打断/放弃；未被污染（畸形块、播放失败、停滞、队列超限、`scopeEnd`/`audioEnd` 的 `dropped>0`）。`turnId` 非空时回显，零块 run 不带 `turnId`。**每个 runId 至多一次**：`scopeEnd` 已触发过后迟到的 `audioEnd` 不会再发。被污染 run 永不发 `playedRun`，但其中真正播完的块仍逐个发送 `played` 并累加 `playedMs`。 |
| `interrupt{playedMs,runId?,turnId?}` | 用户打断时由播放线程 `pause()` → 读取播放头 → 计算当前未完成块已渲染帧数 → `playedMs = 该 run 已完整播完块时长 + 当前块部分渲染时长`（向下取整，绝不超过真实渲染量；污染 run 已真实播完的块也计入 `playedMs`）→ `flush`/释放 AudioTrack → 清空队列 → ledger 放弃所有 open run → 发送帧。暂停/读头后持锁二次核对 `generation.owns(gen)`，避免旧代中断影响新连接。之后同 `runId` 的迟到 `audio`/`audioEnd` 全部忽略；新 `runId` 正常播放。无活动音频时发送 `playedMs:0` 的匿名 interrupt。 |
| `mute{muted}` | 见 §4「静音（本机）」：只走 WS、无 HTTP 回退；只在本地显式切换时发送，重连时若本地静音则重发 `muted:true`（不重发 `false`）；以 Host 的每连接 `state{explicitMuted,muted}` 对账。 |
| `ping{t}` | `pingInterval(10s)` 的 OkHttp 协议层 ping；应用层每 10 s 一个 `ping{t=epochMs}`（静音期间也发）；后台每 2 s 检查，超过 8 s 未收到 pong 判定连接死亡并退避重连。 |
| `client-diagnostics` | 每 2 s 一帧累计计数快照（`schema`/`v`/`final`/`at`/`uptimeMs`/`uplink`/`capture`），正常结束关 socket 前发 `final:true`；详见 `docs/client-protocol.md` §13.4 与 §6.4。 |

所有上行文本都是单行 JSON 对象（`org.json`），不使用二进制帧。

### 5.4 HTTP 端点（`MossApi`）

所有请求带 `Authorization: Bearer <token>`、`Accept: application/json`；所有 POST 带 `Content-Type: application/json; charset=utf-8`；**HTTP 与 WebSocket 客户端均不跟随重定向**（`followRedirects(false)` / `followSslRedirects(false)`，防止 bearer 头被重定向到其它源）、不安装 OkHttp 日志拦截器。`call.start`/`call.stop`/`call.interrupt` 使用独立于共享 API 池的零空闲连接池（`ConnectionPool(0, …)`）；Host 对所有响应默认 `Connection: close`（仅成功 `GET /state` 保留 keep-alive），因此客户端不会复用服务端已关闭的空闲连接。

| 端点 | 实现/使用 |
| --- | --- |
| `GET /state` | 已实现（解析 `{state}`），UI 实时状态以 WS 快照/推送为准。 |
| `GET /interactions` | 409 后刷新；`mergeInteractionsSnapshot` 按 `requestId` upsert：已存在卡片用快照中更新的 payload/intent 原地替换，新 id 按快照顺序追加；不复活已解决卡片、不重复。 |
| `POST /interactions/:id/answer` | `HttpUrl.Builder.addPathSegment(requestId)` 做 URL 编码；提问体 `{kind:"question",answers:[{id,selected,custom?}]}`，审批体 `{kind:"approval",outcome:"allowed-once"|"rejected",remember?:true}`（固定按钮同样走此审批体）；始终显式带 `kind`。409 → 关闭并刷新；400/其它 → 卡片内显示错误；401/403 → 终止会话。 |
| `POST /credentials` | 体 `{ref,value,allowBackendModelRead?}`（关闭时不带该键）；值只存在于本次请求体，`finally` 清空输入框，任何 UI 状态/日志/错误都不包含值；成功仅显示 configured 状态。 |
| `POST /control/interrupt` | 仅在 WS 不可用时作为打断回退（`{}`，不能携带 `playedMs`），成功后提示“无法携带已播毫秒”。 |
| `POST /control/call.start` | 首次 WS `onOpen` 后由 `CallStartCoordinator` 调用：`{}`；75 s 读超时；最多 3 次尝试（瞬态失败 600 ms / 1200 ms 退避）；只有 2xx 且 `state` 为 live 状态才启动本地采集/播放；`401`/`403`/`404`/`405`/`501`/`502`/非 live 的 `idle`·`error`·`offline` 等为终态错误。 |
| `POST /control/call.stop` | 仅用户显式挂断发送 `{"stopHost":true,"expectedEpoch":…}`；2.5 s 总预算含最多一次“<300 ms 内快速失败”的重试，外层 3 s 兜底；`stopHost:false` 的诊断形式从不使用；结果（成功/失败/超时）不阻塞本地清理，失败时显示未确认提示。 |
| `POST /pairing/redeem` | 仅配对流程：`Authorization: Bearer <配对令牌>`，body `{"label":<payload.label>}`（无 label 时 `{}`）；成功后只保存返回的设备令牌与新 Host 地址，不保存配对令牌；`401 invalid-token`/`410 already-consumed` → “配对令牌已过期或已使用，请重新扫码。” |

错误包络按 `error.code` 分支处理，不依赖 `message` 文案；HTTP 401/403 由 ViewModel 立即置终态并停止服务，与服务端 WS 4401 路径一致。

### 5.5 关闭码、重连与保活

| 关闭/失败 | 处理 |
| --- | --- |
| `4401 unauthorized`（及 `error:unauthorized`） | 不可自动重试：标记令牌失效、停止采集/服务、提示到 Host 设置页重新生成配对二维码并重新扫码配对。`onClosing` 捕获服务器原始 close code，避免被客户端 1000 应答覆盖。 |
| HTTP `401` / `403` | 终止并分别标记 `tokenInvalid` / `forbidden`；不自动重试。 |
| HTTP `404`/`405`/其它 4xx | 终止并提示地址/方法问题（配置错误，避免无限重试）。 |
| `1001` 网关重启、`1009` 消息过大、`4001` 旧连接被新连接取代、`4002` token 连接空闲超时、`1000`（非本端主动）、`1013` 慢消费者、未知 close、`onFailure` 无 HTTP 响应（含 1006 等） | 退避重连：**1 s → 2 s → 4 s → 8 s → 16 s → 30 s 封顶**，每步加 0–20% 抖动且最终不超过 30 s；成功后计数清零。 |
| **TLS/证书异常**（`SSLPeerUnverifiedException` 主机名不匹配、`CertificateException`/`CertPathValidatorException` 证书链不受信任/过期、`SSLHandshakeException` 或其它 `SSLException`，含 cause 链） | **终态，不重试**：`ConnectionClassifier` 归为 `Terminal`，给出可诊断中文提示（主机名校验失败/证书链或过期/TLS 握手失败），停止重连并结束会话。 |
| 其它 `onFailure`（超时、DNS 失败、连接被拒等） | 退避重连；`ConnectionClassifier.Retry.note`（如“网关暂时不可用（503）”“连接超时（SocketTimeoutException）”“无法解析 Host 地址（UnknownHostException）”“网络错误（IOException）”）经 `onReconnecting(attempt, delayMs, note)` 上报 `CallRuntime.onReconnecting`，以提示条显示诊断；连接成功后清除。心跳超时上报“心跳超时：8 秒内未收到 pong 响应”。 |
| 网络切换 | `ConnectivityManager.registerDefaultNetworkCallback`：`onAvailable`（默认网络变化）主动作废旧 socket 并立即重连；等待退避中网络恢复则立即重试一次，之后失败继续退避；`onCapabilitiesChanged(INTERNET)` 仅在等待重连时提前触发。 |
| 心跳超时 | 主动 `cancel()` 旧 socket，进入与断线相同的退避流程。 |
| 上行链路健康信号（不依赖关闭码） | `UplinkPipeline.healthTick` 在以下情况返回不健康，socket 层据此主动重连：实时队列持续 ≥80% 高水位 2.5 s；2 s 窗口内丢帧 ≥5 且队列仍处高水位；OkHttp 出站积压 `ws.queueSize()` 持续 >64 KiB 达 4 s；连续 3 次 `ws.send` 返回 false/抛错。瞬态丢帧已排空不算拥塞。 |

每次重连都是全新连接：`generation` 由**进程级单调 `ConnectionGenerations.next()`** 分配（跨重连、跨新会话永不复用）→ `PlaybackEngine.onConnected` 清空队列/未播音频/放弃集合并重建 ledger；`seq` 归零；`CallRuntime.onTransportDropped` 清空 pending 交互与通话状态（随后由快照重建）；旧 generation 的 `played`/`playedRun`/`interrupt` 一律被 `sendReceipt(generation, …)` 丢弃，断线时未完成的 run 不会发送 `playedRun`。旧 socket 的回调通过 `attemptId` 失效，不会产生重复重连。`MossWebSocket.onOpen` 在 `stateLock`（按固定锁序 `stateLock → sendLock` 内嵌 `sendLock`）下原子核对 `stopped/attemptId == myAttempt/connecting`，同锁安装新 generation、重置 `seq`、置 `transportReady`、按当前静音态重报 `mute`（只有本地静音时才发 `muted:true`）并回调 `onSocketOpen`；过期尝试的 `onOpen` 直接 `close(1000,"stale")`，不会触碰新连接的 transport。

### 5.6 背压与丢块

- 服务端可能静默丢弃音频块并令 `chunkId` 不连续：`audio` 帧或 `audioEnd` 上的 `dropped>0`（或 `scopeEnd` 帧上的 `dropped`）会污染该 run。被污染的 run 不发 `playedRun`，但仍按实际收到的块发 `played`；无丢块且实际收到的块播完后才发 `playedRun`。`audioEnd` 自身也可能在极端拥塞时被丢弃。
- 本地发送侧：`UplinkPipeline` 以时间预算而非“按字节上限丢最新帧”管理实时队列（700 ms；最旧帧先丢），并有 3000 ms 预滚环、900 ms 过旧帧丢弃、链路健康重连（见 §5.3/§5.5）。丢因分别计数并上报诊断（`dropQueueOverflow`、`dropBackpressure`、`dropNotReady`、`dropNoSocket`、`dropEncodeError`、`dropSendFalse` 等）。

---

## 6. 音频实现细节

### 6.1 采集与麦克风路由

- **设备选择**：连接设置页的「麦克风设备」选择器持久化一个偏好。自动模式按 `蓝牙 SCO → BLE 耳机 → 有线耳机 → USB → 机身麦克风 → 其它` 的优先级选择（实际以系统报告与权限为准）；显式选择设备时强制使用。蓝牙输入需要 `BLUETOOTH_CONNECT`（Android 12+ 运行时权限），拒绝时蓝牙输入不可选并回退非蓝牙输入。
- **蓝牙 SCO 路由**：选择蓝牙麦克风时，API 31+ 用 `AudioManager.setCommunicationDevice(btDevice)`，API 26–30 用 `setMode(MODE_IN_COMMUNICATION)` + `setSpeakerphoneOn(false)` + `startBluetoothSco()`；`ACTION_SCO_AUDIO_STATE_UPDATED` 与 `AudioDeviceCallback` 驱动异步状态，超时/失败时有界重试并回退到非蓝牙输入（界面给出提示，不覆盖已保存偏好）。通话结束恢复系统音频模式/扬声器状态并清除通信设备。
- **采集格式**：优先 `AudioRecord` 直接 16 kHz / 单声道 / PCM16LE；若 `getMinBufferSize`/创建失败，回退到设备支持的采样率（`48000 / 44100 / 32000 / 24000 / 8000`）并以 AudioRecord 实际报告 `sampleRate` 为准，软件重采样到 16 kHz（48k/32k 分组平均抽取，44.1k/24k 全局分数位置线性插值，8k 线性上采样）。`Pcm16FrameChunker` 输出固定 640 字节小端 PCM16 帧。
- **音源与 AEC**：内置/系统默认麦、蓝牙 SCO 优先 `VOICE_COMMUNICATION`（平台回声消除只在通信采集路径上有保证）；有线/USB 耳机优先 `VOICE_RECOGNITION`（利于 ASR）。显式 `AcousticEchoCanceler` 在设备支持时创建并校验 `getEnabled()`，不可用/未验证时不做软件 AEC；采集诊断中上报 `source`/`routedDeviceType`/`audioMode`/`aec*`。
- **采集引擎（`CaptureEngine`）**：独立采集控制线程管理一个活生产者 `AudioRecord`；路由变化或读错误时以 make-before-break 方式启动候选单元，候选需通过路由匹配与能量/首帧校验后才切为生产者，随后停止旧单元并刷出尾部；失败按指数退避重试，多次失败后回退系统默认输入，并保留有界重试预算。切换期间重叠的重复帧被丢弃、旧/新帧按序衔接（不补零）；read 返回 0/异常/长时间停滞会触发重建并计入 `capture` 诊断（`rebuildCount`、`retryCount`、`lastRebuildGapMs`、`lastRebuildOverlapMs` 等）。
- **静音**：采集线程仍运行；`MuteSyncPolicy.uplinkMuted`（本机显式静音或 Host 报告本连接有效静音）时帧在入队前丢弃、不计 `seq`。解除静音即时恢复上行，不重建采集、不丢首帧。
- 采集线程与网络/播放线程解耦；`AudioRecord` 读取循环不因短时网络抖动阻塞。

### 6.2 播放、回执、增益与首播门控

- **播放轨**：专用播放线程独占 `AudioTrack`（`ENCODING_PCM_16BIT`、`CHANNEL_OUT_MONO`、`MODE_STREAM`，按每块 `sampleRate` 创建/切换）。按路由选择 `AudioAttributes`：内置扬声器/听筒用 `USAGE_VOICE_COMMUNICATION`（平台 AEC 需要 TTS 作为通话 far-end 参考）；蓝牙/有线/USB 耳机默认 `USAGE_MEDIA`（媒体音量）；`CONTENT_TYPE_SPEECH`。**usage 不能热改**：路由变化时当前轨把已写入块全部播完并正常发回执，下一条轨才用新 usage 重建；播放队列里的后续块在新轨继续，不丢帧、不改回执语义。
- **起播/写入顺序**：创建 AudioTrack 只建 INITIALIZED 轨（不立即 `play()`）；API 31+ 尽力 `setStartThresholdInFrames(1)` 并读取实际阈值。写入线程先按“prime-before-play”连续写入同采样率块直到达到实际起播阈值（若设备拒绝降低阈值则需多块缓冲；缓冲满或等待 >2 s 时也会开始播放，避免永久停顿），随后以非阻塞小片（4 KiB）持续写入，不在块边界等待播放头，避免欠载。队列空闲 1.5 s 后释放播放轨。
- **采样率切换**：新采样率的首块不写入旧轨；已写入旧轨的块全部渲染并回执后关闭旧轨，再创建/预热/播放新轨。绝不把 24k/48k 数据写进 16k 轨。
- **真实回执**：记录每块在轨上的帧范围；播放头越过块末帧才发 `played`。`playedRun` 由 `RunLedger` 在“`scopeEnd:true` 或 `audioEnd` 已收到 + 该 run 所有已接受块播完 + 未污染/未放弃”时发一次。欠载、`write()` 返回、入队都不算播完。队列最多 256 块 / 2 MiB（另有当前播放块）；超限丢弃新块并污染该 run。已写入但 5 s 无进展或 `write()` 连续 4 s 返回 0 → 判定停滞：提示诊断、污染受影响 run、跳过其块并释放轨，绝不说谎发 `playedRun`。
- **打断**：`interruptRequested` 由播放线程定期检查；`pause()` → 读播放头 → 计算已渲染毫秒 → flush/释放轨、清空队列、放弃所有 open run → 发送一次 `interrupt{playedMs,runId?,turnId?}`；被放弃 run 的迟到帧/`audioEnd` 不产生回执。断线/重连断开时清空队列与 ledger、放弃全部 run，不发 `playedRun`。
- **应用侧增益（单层）**：只有 PCM16 乘一个“按 usage 的常数上限”，`AudioTrack` 轨级增益保持 1.0（`playbackTrackGainPermille` 恒 1000，`playbackPcmGainPermille` 为实际生效层）：`USAGE_MEDIA` = 1.0（1000‰）；`USAGE_VOICE_COMMUNICATION` = 0.25（250‰，−12 dB 安全上限）。应用侧**不随任何流音量档位缩放**，音量键完全交给平台（内置扬声器/听筒：`STREAM_VOICE_CALL`；蓝牙 SCO：`STREAM_BLUETOOTH_SCO`；耳机变体 A：`STREAM_MUSIC`）；`index=0` 时应用侧也不乘 0。三路流音量（`playbackVoiceCallVolume*`/`playbackMusicVolume*`/`playbackScoVolume*`）只作为平台档位证据上报。
- **耳机播放流类型 A/B 对照开关**（完整诊断对话框内，持久化默认关）：A（关）= 耳机 `USAGE_MEDIA`；B（开）= 耳机改用 `USAGE_VOICE_COMMUNICATION`，因此应用侧自动取 250‰ 上限。以 SharedPreferences `commit()` 同步落盘（写失败不回显为已切换，读失败回退 A）；仅改变耳机路由的播放 usage，不改采集/路由/AEC；当前轨排空后重建生效。
- **首播门控（仅蓝牙目标）**：本通目标麦克风为蓝牙且路由尚未真正生效时，暂缓创建首条播放轨，最多约 **2000 ms**（超时无条件放行，照常开播，不报错、不永久静音）；非蓝牙目标不等待。真实就绪证据（本次尝试的 SCO `CONNECTED` 广播或 AudioRecord 路由匹配目标，或真实播放轨输出路由已是蓝牙设备）需保持约 **250 ms** 稳定窗口才放行；窗口内收到 `DISCONNECTED`/非就绪更新会撤销并继续等待。首次尝试失败后若本通重试预算仍有剩余，临时回退非蓝牙期间也保持门控，直到重试就绪、预算耗尽或超时。门控只在首段开播前 arm 一次，放行后不再 hold。等待期间 PCM 进入既有有界队列，开播后按序播放并正常回执，不丢帧。
- **输出路由/证据诊断**：`outputRoutedDeviceType/Id` 只取**真实播放轨**的 `getRoutedDevice()`，不使用静音探针轨；每通保留最近一次成功采样（`outputRoutedRetained=1` 表示当前无实时轨/读取失败，上报的是保留值；从未采样才 `-1`；每通开始清空保留值）。`audioMode` 同理保留本通最近一次通话中的非 NORMAL 模式（`audioModeRetained`）。门控/路由决策只吃实时采样，不吃保留值。

### 6.3 音频焦点

- 状态机 `AudioFocusStateMachine`（纯 JVM）驱动 `AudioManager` 焦点：`REQUEST_GRANTED` → 播放；`REQUEST_DELAYED` → 暂停并保留焦点申请、ledger 与待播队列，收到系统 `GAIN` 自动恢复；`LOSS_TRANSIENT`/`LOSS_TRANSIENT_CAN_DUCK` → 暂停（暂停期间不产生 `played`），`GAIN*` 自动续播；`LOSS_PERMANENT` → 放弃焦点、清空待播队列并放弃全部 open run（不产生虚假回执）、硬暂停并提示，迟到 `GAIN*` 不自动恢复，需用户点「恢复播放」或回到前台显式恢复；`SESSION_END` → 释放并忽略后续事件。
- **首次申请被拒不再是终局**：进入 `LOST_PERMANENT`（清队列防积压）后，由 `AudioFocusRetryPolicy` 每约 1 s 有界自动重试（默认最多 10 次）；获批后恢复播放。主界面 `onResume`/服务回前台或用户点「恢复播放」会立即重新申请并重置重试预算；会话关闭取消重试。
- **先申请焦点再播放**：`PlaybackEngine` 在焦点暂停/永久丢失期间不 dequeue、不创建、不 `play()` 新轨（Android 12+ 会对无焦点启动的轨静音）。`AudioFocusRequest` 使用与播放轨同源的路由相关 usage（`AUDIOFOCUS_GAIN`、`setAcceptsDelayedFocusGain(true)`）。
- **usage 变化不扰动已持有焦点**：`AudioFocusUsagePolicy` 在通话中路由/实验切换时，若焦点已持有（GRANTED 或 DELAYED）则保留原申请（AudioAttributes 对焦点只是建议性；缓存请求仅在下次自然申请时按新 usage 重建）；若未持有则只丢弃未持有的缓存请求，不调用 abandon、不驱动状态机。因此 usage 切换不会因重申请失败/延迟而清队列或暂停播报。
- 通话期间持有 `PARTIAL_WAKE_LOCK`（`MossConcertante:call`），挂断/服务销毁释放。

### 6.4 诊断与上报

- 每 2 s（及结束前 `final:true`）经 `/audio` WS 发送 `client-diagnostics`：`uplink`（30 个计数）与 `capture`（采集/路由/增益/门控/输出路由等计数与 ASCII 枚举），**累计值**、无音频内容/文本/令牌/设备名。字段名、范围与 `-1` 语义见 [`docs/client-protocol.md`](../docs/client-protocol.md) §13.4；网关按白名单逐字段校验并原样交 Host 落盘到 `diagnostics/<callId>.json` 的 `clientDiagnostics`。
- 输出路由保留值：`outputRoutedDeviceType/Id`、`audioMode` 在无实时轨/模式已恢复时上报本通最近一次真实采样，并用 `outputRoutedRetained`/`audioModeRetained` 标记；`outputRoutedDeviceType/Id` 只来自真实播放轨的 `getRoutedDevice()`。
- 诊断目标：区分“流内静音空洞/客户端未发”（`capture.overrun*/rebuild*/chunker*`、`uplink.drop*/preroll*/notReady*`）与“到网关后/连接层丢失”（`gaps`、`host.rejectedByReason`、`connection.shed*`）。
- 完整诊断对话框中的“本地 PCM tap”默认关，仅在用户显式开启后把上行 PCM 写到应用私有目录供本机排障，不自动上传；会话结束/关闭即停止。

### 6.5 JVM 单测

`app/src/test/java/com/mossconcertante/` 下全部是纯 JVM 单测（`testDebugUnitTest`，无需设备/模拟器），覆盖：协议帧编解码与畸形帧、`RunLedger` 回执（`played`/`playedRun`/`scopeEnd`/`audioEnd`/污染/打断/`playedMs`）、上游鉴权与配对内容解析、`HostAddress`/地址与令牌规则、`ClientDiagnostics` 映射与 `-1` 哨兵、`MuteSyncPolicy`、`AudioFocusStateMachine`/`AudioFocusRetryPolicy`/`AudioFocusUsagePolicy`、`PlaybackStartGate`、采集重建/候选校验/麦克风排序、`CallAudioPathPolicy` 与 PCM 增益/DSP、下行队列/播放诊断、`CallStartCoordinator`/`CallStartPolicy` 与 `HangupCoordinator`/`HostStopGate`、`ConnectionClassifier`、`Backoff`、`UplinkPipeline` 等。HTTP/WS 传输层与真实 `AudioManager`/`AudioTrack`/Compose/Keystore 行为以真机为准（见 §9）。

---

## 7. 安全设计

- **令牌存储**：`EncryptedSharedPreferences`（`MasterKey` AES-256-GCM，键 AES-256-SIV、值 AES-256-GCM，由 Android Keystore 保护），文件名 `moss_concertante_secure`；不写普通 SharedPreferences/文件/日志/通知/URL/剪贴板。`allowBackup=false`、`fullBackupContent=false`、`dataExtractionRules` 排除 sharedpref，防止云备份/换机迁移带出密文导致 Keystore 解密失败或泄露。Keystore 不可用时降级为**仅内存**并在界面警告，绝不降级为明文落盘。`SecureSettings.save`/`clearToken` 使用同步 `commit()` 并检查返回值；写入失败或抛异常时立即把 `storageAvailable` 置 false、清空 `prefs` 引用（后续仅内存）并刷新 UI 警告。
- **持久化的只有设备令牌**：扫码/粘贴完整配对内容后先兑换再保存；配对令牌永不落盘，失败不覆盖旧配置。Host 地址与令牌经规范化后保存；令牌从不出现在 URL/日志/异常文案中。
- **不回显**：令牌输入框始终空白（占位符只说明“已保存/未保存”），密码变换；保存后立即清空 Compose 状态。连接设置对话框同样不回填令牌。凭据 `value` 密码变换、保存后（无论成败）在 `finally` 清空；任何 StateFlow/UI 文案/日志/异常消息都不含值。Host 返回的错误文案由 Host 脱敏，客户端仅截断展示。
- **扫码/粘贴配对**：二维码/配对内容是 v1 JSON，含**明文一次性配对令牌**（与 Host 只显示一次的令牌等价）。二维码只在桌面 Host 设置页弹窗内显示，60 秒自动清除，关闭/重新生成即吊销；Android 不展示二维码，只在内存中解析并立即兑换。`PairingPayload` 只接受 `ws://`/`wss://` 且继续执行 HostAddress 的明文仅 Tailscale/回环规则，杜绝把令牌送进任意外部地址或 URL 查询串。ZXing 扫描完全离线、不上传图像；Android 不向剪贴板写入任何令牌，只在用户点击「粘贴访问令牌」时读取一次，不记录内容。
- **日志**：不安装 OkHttp 日志拦截器；不记录请求/响应体、令牌、凭据值、音频内容或转写。`PlaybackEngine` 会输出播放轨诊断日志（采样率、usage、增益、缓冲/起播阈值、路由等计数/状态，tag `MossPlayback`），不含音频内容/设备名/令牌。界面提示只使用错误 code、脱敏 message、异常类名。
- **明文边界**：`network_security_config` 在平台层允许 cleartext（Android 安全配置无法按 IP 段设置），因此**应用层** `HostAddressParser` 强制 `ws://`/`http://` 仅可用于 `100.64.0.0/10`、`fd7a:115c:a1e0::/48`、`*.ts.net`、`127.0.0.1`、`::1`、`localhost`；其它主机必须 `wss://`/`https://`。Tailscale WireGuard 为这些明文端点提供链路加密；应用自身不开放任何监听端口或公网接口。TLS 只信任系统 CA（`trust-anchors system`）；HTTP 与 WebSocket 客户端均不跟随重定向；TLS/证书失败归终态诊断而不是无限重连。
- **授权**：审批只能由用户明确点击「批准一次」/「拒绝」产生；回执/字幕/语音/播放事件不参与授权。审批与提问显示 Host 原始载荷，不显示 MOSS 转述。
- **界面保护**：`FLAG_SECURE`；通知只显示状态与计数；`allowBackup=false`；无 WebView/JS 桥。
- **HTTP 回退**：WS 不可用时的 `POST /control/interrupt` 仍带 Bearer 头并走同一地址/令牌策略，不降级认证。手机静音**不会**调用 Host 的全局静音 `POST /control/mute`（避免静音电脑）。
- **诊断隐私**：`client-diagnostics` 与界面诊断只含计数/状态/ASCII 枚举，绝不包含音频、转写、凭据、令牌或设备名；本地 PCM tap 默认关且仅应用私有。

---

## 8. 已知限制与协议边界

1. **`state` 帧不含“当前目标”**：协议 `state` 只有通话状态、代际、静音与 `uplink` 来源信息，不含会话名/任务/目标。界面因此仅在有待处理交互时用其 `sessionId` 作为“当前目标”，否则明确显示“未推送”。若要显示真实目标，需要协议新增字段，客户端可向前兼容未知字段。
2. **`state` 无下行音频/转写重放**：重连时旧音频、`audioEnd`、`error` 不重放；只补发当前通话最近 ≤50 条转写与 pending 交互/凭据提醒。断线时未播完的 run 不发 `playedRun`。
3. **`playedRun.turnId` 可选**：零块 run 从未观察到 `turnId`，客户端按规范省略该字段，只发 `{type:"playedRun",runId}`；若 Host 需要该字段，应让 `audioEnd` 携带 `turnId` 或接受缺省。
4. **畸形/不可播放音频块的语义**：协议未逐项规定客户端遇到坏 `data`/不支持的 `sampleRate`/非布尔 `last`/非布尔 `scopeEnd` 时的回执。客户端保守处理为“污染该 run → 不发 `playedRun`，跳过其剩余未播块”；已接受且真正播完的块（含污染瞬间仍在播放的块）仍逐块回 `played` 并累加 `playedMs`。解析失败但可提取 `runId` 的畸形 `audio` 帧也会先污染该 run，使其 `audioEnd` 不会被误判为零块完成。
5. **`sampleRate` 合法范围**：协议说下行可为 16000/24000/48000 等、未规定上下界；客户端接受 4000–192000 Hz 的整数（AudioTrack 支持范围），范围外视为不可播放并污染该 run。
6. **`interrupt` 的 `playedMs` 取整**：客户端用已渲染采样数/采样率累计后向下取整为整数毫秒（不虚报）；协议允许非负有限数字。
7. **`interrupt` 无活动音频时**：仍发送 `{type:"interrupt","playedMs":0}`（协议允许仅 type 的最小帧），网关会调用 `host.interrupt()`；`runId/turnId` 仅在能关联到 open run（包括已播完但尚未收到 `audioEnd` 的 run）时携带。
8. **静音与全局层**：手机静音只走 WS `mute`，无 HTTP 回退；若桌面设置了 Host 全局静音层，手机会在本连接有效静音（`muted:true`）但显式开关仍为本地值，解除全局层后自动恢复上行。这属于 Host/桌面行为，手机不修改全局层。
9. **`GET /state` 未参与主流程**：WS 每次连接/重连的 `state` 首帧满足实时性；REST `getState` 作为客户端能力保留。
10. **`interactionResolved` 的 409 刷新合并**：`POST` 返回 409 时关闭该卡片并 `GET /interactions`；若 Host 仍列出该请求（答案不符合 schema），客户端把它记入本地 resolved 集合，本次通话内不会复活；重连时同一 resolved 集合仍生效。若希望 409 后由 Host 重新推送，需要区分“已由他端处理”与“schema 不接受”的错误码。
11. **音源/路由与 AEC**：自动麦克风排序与 SCO 路由为启发式，`VOICE_COMMUNICATION`/`VOICE_RECOGNITION` 的优先级因 OEM 而异；平台是否把耳机 `USAGE_MEDIA` 播放纳入 AEC 远端参考不保证（可用诊断对照开关切到通话模式观察）；不提供软件 AEC。蓝牙/Call 音频的稳定性和音量仍依赖系统；音量键交给平台，不同机型/耳机音量步进不同。
12. **验证边界**：JVM 单测与静态检查不依赖设备；真实 MOSS/DSH 会话、Tailscale 真机连通与吊销 UI、Android 8–16 真机行为、息屏/OEM 后台持续采集、蓝牙/听筒/SCO 路由、真实回声消除效果、AudioTrack 播放与 `played`/`playedRun`/`interrupt.playedMs` 时序需在真机上验证。无头模拟器的 AudioTrack 不推进播放头，App 按设计会检测“播放头停止推进”并在约 5 s 后放弃当前块、不发播完回执，因此模拟器上无法验证真实播放回执（详见 §9）。
13. **Tokens**：`TokenRules.validate` 只做非空/无空白/长度上限的安全校验，不硬编码 `mlg_` 前缀（以便兼容测试令牌/后续格式）；`looksLikeHostToken` 仅用于提示。
14. **HTTP 明文与 `network_security_config`**：平台层无法按 `100.64.0.0/10` 配置域白名单，因此采用“清单允许 + 应用层强制仅 Tailscale/回环”的纵深方案；若未来网关提供 TLS（wss/https），客户端已支持。
15. **凭据提醒“忽略”仅本地隐藏；无凭据列表可刷新**：网关 HTTP 端点只有 `POST /credentials`（无 `GET /credentials`、无 dismiss 端点）；`credentials.list` 与 `credentials.dismissRequest` 仅桌面经 Host RPC 可用。Android 的“忽略”只在本次通话内隐藏对应 `requestId`，不通知 Host；重新开始通话后若 Host 仍 pending 会再次弹卡。保存成功也只更新本地提醒状态（Host 随后广播 `credentialRequestResolved`）；App 本身没有凭据列表 UI/端点可刷新。提醒卡保存不携带 `allowBackendModelRead`（沿用 Host 默认/已有开关），如需开启后端读取须使用顶部锁形对话框的高风险确认。
16. **release 签名 / lint / security-crypto 弃用**：`release` 复用 debug 自签证书仅适合侧载；lint 未作为构建门禁（`abortOnError=false`/`checkReleaseBuilds=false`）；`security-crypto` `1.1.0-alpha06` 已被上游弃用但仍用于 Android Keystore 加密存储（未降级明文）。详见 §2「已知构建项」，发布前需另行处理。
17. **Android 上行的截断/空洞语义**：`UplinkPipeline` 与 `CaptureEngine` 以真实 PCM 预滚/平滑切换尽量减少断流，不合成静音；但长时间断网超出 3000 ms 预滚环、实时队列 700 ms 超预算或平台采集 overrun 仍会造成音频缺失。客户端通过 `client-diagnostics` 上报计数供 Host 对齐，不保证丢帧后服务端转写完整。

---

## 9. 验收要点（真机）

- **权限/前台服务**：Android 8–15 首次点「开始通话」依次请求麦克风、通知（13+）；分别拒绝后均不启动采集并有提示。Android 14/15 系统前台服务类型为 `microphone|mediaPlayback`、通知常驻；Android 11–13 走普通前台服务分支；息屏/切后台 5 分钟后仍可上行并播放下行（按 OEM 省电设置）。
- **配对兑换**：Host 生成配对二维码（确认显示 `ws://<Tailscale>:<端口>/audio` 与可达提示）→ 手机「扫码配对」→ 自动兑换为设备令牌、保存后提示“不会自动连接” → 点「开始通话」成功；再次扫同一二维码得到“配对令牌已过期或已使用，请重新扫码。”；仅回环/网关未运行时生成二维码有警告；60 秒/关闭后二维码与明文消失。另验证「粘贴访问令牌」：完整配对内容自动兑换，纯 `mlg_…` 设备令牌直接保存到已填地址。
- **开始/加入通话**：手机点「开始通话」后状态变为“通话中”；桌面已有通话时手机 `alreadyActive` 加入且不新开第二通；Host 未配置 Key 或连接失败时手机报错且不启动采集。桌面开始/挂断与手机同步。
- **挂断**：手机显式挂断 → Host 结束共享通话、PC 同步 → 手机提示清除；模拟超时/网络失败 → 手机本地清理并显示“Host 通话可能仍在继续，请在桌面端挂断”；`epoch-mismatch` 不杀新通话；失败/重连/进程销毁不自动发 `stopHost:true`。
- **真实语音回执**：核对 `played` 在每块听后到达 Host、`playedRun` 在 `scopeEnd`（或 `audioEnd`）且所有已收块播完后到达一次；中途打断确认 `interrupt.playedMs` 接近实际已播时长、无迟到块被播放/回执；混合 24k/48k/16k 回复无变调/杂音。
- **音频焦点**：播放中触发 `LOSS_TRANSIENT` → 暂停期间无 `played`、`GAIN` 后自动续播；首次 `REQUEST_DELAYED` → 暂停并等待 `GAIN` 自动恢复；永久 `LOSS` → 释放焦点、无虚假 `playedRun`、显示提示、不会自动恢复；点「恢复播放」或回前台重新获批后继续；首次申请被拒时每 ~1 s 最多自动重试 10 次。
- **蓝牙路由/首播门控/增益**：连接蓝牙耳机开始通话，确认首段语音不早于 SCO 稳定（或 2 s 超时），诊断 `playbackGateReason`/`playbackGateWaitedMs` 有据；耳机媒体音量键可调、内置扬声器走通话音量键；`playbackPcmGainPermille` 恒为 1000（媒体）/250（通话）；切换耳机 A/B 诊断开关后 usage 在下一轨重建生效；输出路由保留值 `outputRoutedRetained` 在结束快照中可区分“曾采样”与“从未采样”。
- **网络/重连**：飞行模式或 Wi-Fi↔蜂窝切换，按 1/2/4/8/16/30 s 退避重连；实时上行预滚不产生 ≥400 ms 人工空洞（在预滚覆盖内）；恢复后收到 `state` + 字幕/交互/凭据提醒快照且不重复、不复活；断线时未完成 run 不发 `playedRun`；`4001`/`4002`/`1001`/`1013` 均按退避重连。
- **令牌吊销**：Host 吊销设备令牌 → 手机 ≤1 s（活跃）或 ≤30 s（空闲）内停止、显示令牌失效、不自动重试；重新扫码得到新设备令牌后可连接。
- **审批/提问**：卡片展示与 DSH 原始请求一致；「批准一次」/「拒绝」仅在 Host 接受时生效；另一端先答时本端卡片自动关闭，再点不会生效；意图审批固定按钮且不发送 question 选项文本；凭据录入后输入框清空、仅显示已配置，错误文案脱敏；开启“允许后端模型读取”必须二次确认、关闭时请求体不带该字段；凭据提醒卡「忽略」仅本地隐藏、`credentialRequestResolved` 能关闭对应卡片。
- **日志脱敏**：`adb logcat` 中无令牌、凭据值、音频 base64、转写/审批内容（`MossPlayback` 诊断日志只含设备/增益/计数）。
