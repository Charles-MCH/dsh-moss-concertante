# dsh-moss-concertante

> 中文 | [English](./README.en.md)

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE) ![Node](https://img.shields.io/badge/Node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933?logo=nodedotjs&logoColor=white) ![DSH](https://img.shields.io/badge/DSH-%5E0.4.0--alpha.1-4D6BFE) [![Android](https://img.shields.io/badge/Android-minSdk%2026-3DDC84?logo=android&logoColor=white)](./android/README.md) ![MOSS-Live](https://img.shields.io/badge/Voice-MOSS--Live-0B7285) ![Tailscale](https://img.shields.io/badge/Remote-Tailscale-242424?logo=tailscale&logoColor=white) [![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

## 简介
MOSS 协奏（MOSS Concertante）是 DeepSeek Harness 的全局语音前台：整个 DSH 同时只保持一通 MOSS-Live 全双工语音通话，你用语音下达的任务会被派发到 DSH 会话里执行。桌面端是一个浮层面板，手机端是原生 Android 客户端，经 Tailscale 私网接入。当前版本 0.0.3，MIT 许可。

## 功能介绍
- **一通全局通话**：整个 DSH 同时只有一通 MOSS-Live 全双工通话，不随当前对话切换；任务经 MOSS 官方委派进入你选定的白名单会话，由该会话的主代理执行。未送达的回执本地排队，下次通话取回摘要。
- **桌面浮层面板**：开始/加入、静音、打断播报与挂断，查看任务状态、结果与实时字幕。
- **提问与审批**：提问可播报并在电脑或手机上作答；权限审批与意图审批只能由你本人明确批准或拒绝，语音前台只提示、不代答。
- **手机远程接入**：原生 Android 客户端经 Tailscale 私网接入，可开始或挂断共享通话，并在手机上处理审批、提问与凭据录入。
- **凭据与摘要**：后端模型请求尚未录入的凭据时，桌面与手机都会提示并可录入；通话摘要可选用模型生成，是否上云由你决定。
- **LLM 审核（默认关闭）**：可选用 MOSS 文本模型或 DSH 辅助模型，对派发看门狗的判断做复核，并在播报前对绑定任务的文本做去重与数字等文本核对；超过 2000 码点才允许摘要到 1800 码点以内并由代码追加指路句，最终回执永不丢弃；模型输出先经代码校验才采用：复核结论只决定是否提醒，通过校验的事实说明（factLine）随提醒播报，摘要经数字/字符/书名号接地校验后用于播报；提示词、审核输入与模型原文不进对话、不被播报，任何失败都回退到确定性规则路径。
- **语音直供工具**：在设置页勾选 DSH 自带、插件与 MCP 的工具，供 MOSS 语音前台直接调用（默认关闭）；常见写入、执行与审批类工具被内置排除表硬性排除，其余工具中疑似写入、慢查询或风险未知的仅作提示、仍可自行勾选，需要审批的调用会失败并提示改走后台会话委派；直供工具最多 120 个。
- **只读语音状态流**：进程内 Cordis 服务 `mossConcertanteVoice` 与只读 SSE 端点（经 DSH Host 鉴权、仅 owner 可访问的 `GET /api/moss-concertante/events`、需设备令牌鉴权的网关 `GET /events`）对外提供语音状态，不改变通话与音频链路。接口见 [`docs/voice-status-interfaces.md`](./docs/voice-status-interfaces.md)（完整契约见 [`docs/voice-status.md`](./docs/voice-status.md)）。

## 安装/快速开始
**要求**：DSH `^0.4.0-alpha.1`、Node `^24.22.3 || >=26.13.1`；Android 客户端需 Android 8.0 及以上（minSdk 26）。

本插件尚未发布到 npm，提供两种安装方式：

**方式一（推荐）：直接安装预构建**

1. 在 DSH 中从 `https://github.com/Charles-MCH/dsh-moss-concertante.git#prebuilt` 添加插件。
2. 启用插件后，在 DSH 设置中完成 MOSS 凭据等配置，即可开始通话。

**方式二：从源码构建安装**

1. 克隆本仓库到本地目录。
2. 在仓库根目录执行 `npm install`，再执行 `npm run build`（构建产物不入库，必须本地构建）。
3. 在 DSH 中添加该本地目录的插件并启用。
4. 在 DSH 设置中完成 MOSS 凭据等配置，即可开始通话。

### Android 端
1. 安装 Android 客户端 APK，构建与安装方法见 [`android/README.md`](./android/README.md)。
2. 在 DSH 设置中生成配对二维码。
3. 用手机扫码完成配对。
4. 开始通话。

手机与桌面共享同一全局通话。远程接入需电脑与手机处于同一 Tailscale tailnet 下，并在 DSH 设置中开启 Tailscale 绑定；配对内容中的明文 `ws://` 仅允许 Tailscale 私网地址与本机回环，局域网地址会被拒绝。

## 注意事项
- **网络边界**：网关默认只监听本机回环 `127.0.0.1:17862`，Tailscale 绑定默认关闭；需要远程时只绑定本机 Tailscale 地址，**不要把端口暴露到公网**。修改端口或绑定后需重载插件或重启 DSH。
- **令牌**：令牌明文只在创建时显示一次，插件只保存哈希；设备令牌可即时吊销，配对令牌一次性使用、默认 15 分钟有效。
- **凭据**：每个用户凭据的“允许后端模型读取”默认关闭，仅允许引用；开启后明文会进入模型上下文、DSH 会话、工具日志与所选模型提供方日志，需单独高风险确认。MOSS API Key 永不可被后端模型读取；凭据明文不进入语音、字幕或日志。
- **云摘要**：所有摘要 provider 都需显式开启云摘要同意才会调用模型，未开启时使用固定模板降级；开启后，相关通话摘要会离开本机并发送给所选模型提供方。
- **Android APK**：当前为自签 debug 构建 demo，仅供自测与侧载。
- **旧插件不兼容**：不兼容 `dsh-moss-live` 与 `dsh-realtime-assistant`，也不读写它们的数据；本插件数据目录为 `~/.dsh/moss-concertante/`。
- **音色**：可用性以 MOSS 账号为准；试听需已配置 MOSS API Key。

## 能力侧重点对比表
下表只比较能适配 DSH 的项目在功能定位上的差异，不构成性能或质量排名。

| 项目（链接 + 版本） | 功能定位 | 适合谁 |
| --- | --- | --- |
| **[dsh-moss-concertante](https://github.com/Charles-MCH/dsh-moss-concertante)**（本项目，v0.0.3） | DSH 全局语音前台：整个 DSH 共用 MOSS-Live 全双工通话，任务派发到选定会话；桌面浮层面板，原生 Android 客户端经 Tailscale 私网接入 | 要全局长听、在手机上处理审批与凭据，并希望只走私网远程接入的人 |
| [dsh-moss-live](https://github.com/HudsonHuang/dsh-moss-live)（npm 0.1.5 · 2026-12-02） | DSH 会话内的全双工语音面板，任务交给子代理；无原生 App、无远程入口 | 只在 DSH 会话内用语音、想走最短接入链路的人 |
| [dsh-realtime-assistant](https://github.com/776138506/dsh-realtime-assistant)（npm 0.2.1 · 2026-12-17） | MOSS Live / OpenAI Realtime 双协议，复用 DSH Go 原生电话按钮与通话页 | 已用 DSH Go、需要双协议实时语音的人 |
| [Jev-Interaction](https://github.com/native-bond-lab/Jev-Interaction)（v0.5.2 · 2026-12-16） | 可编程话轮的全双工语音层，支持 Claude Code / DSH，语音栈可替换 | 想自行调整话轮策略或替换语音栈的开发者 |
| [Happy Next](https://github.com/hitosea/happy-next)（v2.42.0 · 2026-12-24） | 多 Agent 远程终端 + 实时语音，通过 ACP 接入 DSH，有原生 iOS/Android App | 要用原生手机 App 远程管理多个 Agent 的人 |

> 信息来源于 2026-12，依据各项目公开介绍；可能随时间变化。

## 项目地图
```text
dsh-moss-concertante/
├─ src/                  Host 插件：通话管理、MOSS 连接、任务委派、交互与远程网关
├─ client/               桌面浮层：界面、本机音频、二维码与多语言
├─ android/              原生 Android 客户端
├─ test/                 自动化测试
├─ scripts/probe/        MOSS 服务探针脚本
├─ docs/                 功能说明、客户端协议与架构文档
├─ locale/               中英文文案
├─ package.json          包元数据与脚本
├─ icon.svg              插件图标
├─ LICENSE               MIT 许可证
├─ CHANGELOG.md          更新记录
└─ SECURITY.md           安全说明与漏洞报告
```

更多细节与已知限制见 [`docs/DETAIL.md`](./docs/DETAIL.md)，远程协议与架构分别见 [`docs/client-protocol.md`](./docs/client-protocol.md) 和 [`docs/architecture.md`](./docs/architecture.md)，安全说明见 [`SECURITY.md`](./SECURITY.md)。

只读语音状态流的对外接口见 [`docs/voice-status-interfaces.md`](./docs/voice-status-interfaces.md)（完整契约见 [`docs/voice-status.md`](./docs/voice-status.md)）。

## 技术栈
MOSS 协奏是一个 TypeScript / Node.js 的 DSH 插件，实时语音由 MOSS-Live 与官方 SDK `@mossai/mosslive` 提供，桌面界面以浏览器浮层呈现。Android 端使用 Kotlin 与 Jetpack Compose，令牌保存在 Android Keystore。远程通话经插件自带网关与 Tailscale 私网传输，运行数据以 JSON 保存在 `~/.dsh/moss-concertante/`。

## 许可证
[MIT](./LICENSE) © 2026 Hudson Huang；© 2026 Charles-MCH。

## 致谢
- 感谢 **MOSS（MOSS-Live 官方）** 提供实时语音能力与官方 SDK [`@mossai/mosslive`](https://www.npmjs.com/package/@mossai/mosslive)，以及[官方实时对话文档](https://platform.moss.cn/docs/reference/moss-live)与 [OpenMOSS/MOSS-Live](https://github.com/OpenMOSS/MOSS-Live)。
- **[`dsh-moss-live`](https://github.com/HudsonHuang/dsh-moss-live)**：本项目的上游与灵感来源，本插件沿用了它的全局语音前台思路与部分设计。
- 同时感谢 [`dsh-realtime-assistant`](https://github.com/776138506/dsh-realtime-assistant) 与 `voice-control-phone` 等参考项目带来的启发。
