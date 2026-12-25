# M0 真实 MOSS 服务探针

对 `wss://api.mosi.cn/v1/realtime`（默认模型 `moss-live-1.0`，实际回包 `actual_model_id: moss-live-1.1-2026-12-03`）的实测脚本。探针报告为内部文档，未随仓库发布。

## 安全

- API Key 只在运行时从仓库根 `.env` 的 `MOSS_LIVE_API_KEY` 读取，或由环境变量提供。
- 所有发往 `Authorization` 的 Key 不进入日志/输出；写盘前统一经 `redact()` 脱敏：字段名含 `key/token/authorization/secret/password/credential/cookie` 的值替换为 `<redacted>`，字面 Key 与 `Bearer …` 同样替换。
- 原始回包写入 `scripts/probe/out/`，该目录已加入 `.gitignore`，不提交。**不要**把 `out/` 下的任何文件复制回受版本控制的路径前先确认已脱敏。

## 安装

`@mossai/mosslive@0.2.0` 在根 `package.json` 中是 `optionalDependencies`，声明 `"os": ["darwin","linux"]`、`"cpu": ["arm64","x64"]`。macOS/Linux 上普通 `npm install` 会安装它；Windows 上普通 `npm install` 会自动跳过它，插件的构建、测试与运行都不需要它，**只有本目录的探针脚本需要**。

Windows 上运行探针前，需在仓库根目录强制安装 SDK（仅 `npm install --force` 或 `npm install @mossai/mosslive --force` 仍会被当作可选依赖跳过）：

```powershell
npm install --force --os=linux --no-audit --no-fund
```

实测其 Node 入口与 ws 协议栈是纯 JS ESM，按上述方式安装后在 Node 26.13.1 / Windows 可用；如果后续升级 SDK 含原生模块，需要重新评估。探针跑完可执行 `npm ci` 恢复到默认跳过可选 SDK 的干净状态。依赖锁定在 `package-lock.json`。

## 语音素材（离线 TTS）

探针用生成的语音触发模型（非真人录音）。Windows 自带 SAPI 中文语音 `Microsoft Huihui Desktop`，离线生成 16 kHz 单声道 s16le WAV：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/probe/make-audio.ps1
```

输出在 `scripts/probe/out/audio/*.wav`（已忽略）。`make-audio.ps1` 保存为带 BOM 的 UTF-8，以兼容 Windows PowerShell 5.1 的中文字面量。`p4_tool_alt`、`p8_hello` 当前脚本未使用，仅备用。

## 运行

逐项独立运行（每个脚本自己建连、自己优雅挂断）：

```powershell
node scripts/probe/p1-attach.mjs
node scripts/probe/p2-session-update.mjs
node scripts/probe/p2b-tools-limit.mjs
node scripts/probe/p3-media.mjs
node scripts/probe/p4-function-tools.mjs
node scripts/probe/p5-delegation-bridge.mjs
node scripts/probe/p5b-delegation-boundaries.mjs
node scripts/probe/p5c-delegation-final-boundary.mjs
node scripts/probe/p6-cancel.mjs
node scripts/probe/p9-other.mjs
node scripts/probe/p7-reconnect.mjs        # 慢：约 3.5-4 分钟（立即/10s/30s/60s 重连）
node scripts/probe/p7b-instruction-persistence.mjs  # P7 补充：重连后旧 instructions 是否保留（约 15s）
node scripts/probe/p8-idle-heartbeat.mjs   # 慢：约 3-4 分钟（125s 空闲 + 70/130s 空闲）
node scripts/probe/collect-errors.mjs      # 汇总 out/p*.json 中的错误码/关闭码/HTTP 状态
```

或串行总入口（`--only p1,p2` 可挑选；`--skip-slow` 跳过 P7/P8）：

```powershell
node scripts/probe/run-all.mjs
```

## 重要实测约束（脚本已按此设计）

1. **账号并发额度触顶即 HTTP 429 `concurrency_limit_exceeded`**：在测试账号上只允许一个活跃会话时，重叠建连会被 429 拒绝；脚本全部串行。建连逻辑只对 429 按延迟重试并记录每次尝试。
2. **用 `session.close` 优雅挂断**：发送 `{action:"session.close"}` 后服务端回 `session.closed`（含 `usage.audio_duration_ms/video_duration_ms/web_search_count`）。只用 WS close/terminate 不保证并发槽位立即释放。脚本统一先发 `session.close` 再关 WS。探针 P7 故意 `terminate()` 制造突然断线，不做优雅关闭。
3. **入口 URL**：`wss://api.mosi.cn/v1/realtime?model=moss-live-1.0&user=<stable-id>`；鉴权只在 `Authorization: Bearer <key>`。`user` 放 attach body 会被 `invalid_public_request` 拒绝。
4. **输入音频默认是 raw PCM16**（16 kHz mono s16le，20ms=640B 帧）；发送 `{action:"media.mode", binary_protocol:"tagged-v1"}` 后上行每帧前加 1 字节 tag `0x00`（641B/帧）。`media.configure` 可协商输出采样率（16000/24000/48000），下行始终是 raw PCM16（无 tag/头），由 `response.audio.context` 逐块关联，收完回 `playback.chunk.completed`、`playback.completed` 回执。
5. **`session.update`/append 是严格校验**：未知字段或非法值返回 `{action:"error",data:{error:{code:"invalid_public_request",message:"invalid or unsupported request"}}}`，连接通常不关。

## 文件

- `lib.mjs`：`.env` 读取、脱敏、记录型探针客户端、建连 / attach / 优雅关闭、WAV 加载、PCM 分帧、播放回执自动应答、产物保存。
- `p1-attach.mjs` P1 连接与 attach 各变体 + 官方 `connectLive`。
- `p2-session-update.mjs` P2 字段逐项接受度 + instructions 长度边界 + tools 数量粗探。
- `p2b-tools-limit.mjs` tools 上限二分 + 数量/载荷归因。
- `p3-media.mjs` P3 attach 额外字段、tagged-v1/raw PCM16、下行采样率默认与协商。
- `p4-function-tools.mjs` P4 echo 工具全流程（语音触发、回传、续答）。
- `p5-delegation-bridge.mjs` P5 官方 `attachDelegation` 正常流程（thinking/commentary append + ack + final）。
- `p5b-delegation-boundaries.mjs` P5b append 长度/空串/重复 event_id/完成后追加/instructions.append（同一连接内尝试第二次委派用于 final 边界；若被前一任务播报干扰未出现新委派，由 p5c 在全新连接补测）。
- `p5c-delegation-final-boundary.mjs` P5c 最终结果 2001 被拒 / 2000 中文字符（6000B）接受、重复 in_progress/final event_id、最终后追加。
- `p6-cancel.mjs` P6 客户端 `session.delegation.cancel` + SDK abort。
- `p7-reconnect.mjs` P7 未知 session_id、突然断线后立即/10s/30s/60s 重连、旧 delegation、同 event_id 重发（instructions 保留在该脚本里被 final append 播报干扰 → 见 p7b）。
- `p7b-instruction-persistence.mjs` P7 补充：无 append 干扰下重连后旧 instructions 是否保留。
- `p8-idle-heartbeat.mjs` P8 空闲/WS ping/pong/应用层 ping。
- `p9-other.mjs` P9 instructions.append（无/未知 delegation）、knowledge 形状、未知 action 基线。
- `collect-errors.mjs` 从 `out/p*.json` 汇总错误码。
- `run-all.mjs` 串行总入口。
- `out/`（忽略）：`*.json` 脱敏原始时间线/步骤、`*.log` 控制台输出、`audio/*.wav`、`errors-summary.json`。`out/_wait.json`、`out/_release.json`、`out/explore*.json`、`out/smoke.json` 是探索阶段留下的测量草稿产物，不属于正式探针结果。
