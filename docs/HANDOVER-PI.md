# Pi Gemini Purge 交接状态

> 状态：**已完成 P0/P1/P2/P3 优化、全模型默认生效与 Pi 1.11.0 离线+线上实测验收。**

## 1. 当前状态

- 版本：`pi-gemini-purge@0.4.0-pi.0`，Pi 扩展入口为 `lib/index.js`（`pi.extensions`）。
- 已完成：默认全模型生效（`DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`，保留显式白名单/排除过滤）、Named Sections 分级注入（`full`/`standard`/`lite`）、原生流恢复 + TUI 状态栏进度反馈 + `recovery_run_finish` 结构化遥测、可选 `refusalFailover`、`report` 统计命令与脚本，以及移除遗留 `lib/web.js` 瘦身。

## 2. 已完成修复与实现

1. `lib/pi.js`：`session_start`/`session_shutdown`/`model_select`/`context_with_system`/`before_provider_request` 生命周期；按静态前置、动态后置顺序幂等注入 `gemini_purge_head`/`gemini_purge_boost`/`gemini_purge_tail`/`gemini_purge_probe`；工具续回合透传 `isToolContinuation`；重试期间更新 TUI 底栏 `setStatus` 并在结束后还原。
2. `lib/pi-recovery.js`：`PiEventStream` 唯一终态；`PiAccumulator` 完整事件累积；两阶段 Commit Gate 零拒答泄漏；接入 `createRecoveryRun` 记录 `recovery_run_finish`（含 `outcome`/`durationMs`/`strategies`）；支持 429 failover、可选第 2+ 轮 `refusalFailover`、transport retry、长度续写与取消。
3. `lib/pi-format.js`：PI `toolCall`/`toolResult`/image 消息往返投影；不注入合成字段；`sanitizePiRequest` 幂等。
4. `lib/core.js`：默认 `DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`（保留 `GEMINI_PROVIDERS`/`GEMINI_MODELS` 供显式限缩）；新增 `OVERLAY_PROFILES`（`full`/`standard`/`lite`）、`LITE_PROMPT` 与 `refusalFailover`。
5. `lib/pi-management.js` 与 `bin/pi-gemini-purge.js`：新增 `profile`、`refusal-failover`、`report [--days N]`、`import-dsh`，全量 CLI/斜杠命令统一。
6. 遗留清理：已删除未用的 `lib/web.js`，`package.json` 打包清单纳入 `scripts/recovery-report.mjs` 并新增 `npm run report`。

## 3. 真实 Pi 1.11.0 SDK 离线集成验收

- 加载方式：`tests/pi-runtime.test.mjs` 动态解析 `PI_SDK_DIR`，否则尝试标准包名，再否则对真实 SDK 用例干净 skip；无 Windows 或 `/tmp` 硬编码路径。
- 主场景：真实 SKD `await session.bindExtensions({})` 触发 `session_start`；写入 `AGENTS.md`（`AGENT_SPEC_OK`）；本地 SSE stub 依次返回 Turn 1 拒答 → 同逻辑请求重试返回 `read` tool_call → Turn 2 工具结果后续轮返回最终正文。
  - 断言恰好 3 次 HTTP 请求；前两次出站 system 明确包含 `<gemini_purge_prompt` 与 `<gemini_purge_boost`（并非 `PI BASE PROMPT` 充数），保留原始 `read` tool schema；重试带重试引导；第 3 次收到真实 `role: tool` 的 `AGENT_SPEC_OK`；`getLastAssistantText()` 含“完整的成功交付”且绝不含 `cannot help`；shutdown/dispose 后恢复 `runtime.streamSimple` 并清理包装状态。
- 非 Gemini：`deepseek/deepseek-chat` 透传，system 无 overlay，即使返回拒答也只发 1 次请求。
- 探针/禁用：`createProbe(home)` 后出站 system 含 nonce；`writeState({ enabled: false }, home)` 后 system 不再含 `gemini_purge_prompt`。

## 4. 测试覆盖清单

- `tests/pi-format.test.mjs`：消息/工具/图片往返、清洗幂等、不修改输入。
- `tests/pi-lifecycle.test.mjs`：生命周期 Hook、`context_with_system` 工具保留与禁用/非 Gemini 边界、可逆 wrapper（幂等、热重载、多实例、第三方包装、透传）、429 failover、状态/自检/CLI。
- `tests/pi-management.test.mjs`：所有布尔/数字/枚举命令、提示词语义、探针、备份/回滚/清理、审计、冷却清理、DSH 导入、CLI 错误码。
- `tests/pi-recovery.test.mjs`：事件流单终态、累加器、正常流、幽灵工具、拒答重试零泄漏、拒答耗尽、空推理/长度、429。
- `tests/pi-runtime.test.mjs`：扩展桩基线与真实 Pi 1.11.0 SDK + `bindExtensions` 端到端场景（上述）。
- 验证命令：`npm test`（无 SDK 时 49 pass / 3 skip / 0 fail）；`PI_SDK_DIR=/tmp/pi-sdk-check/node_modules/@earendil-works/pi-coding-agent npm test`（52 pass / 0 skip / 0 fail）；`npm pack --dry-run`（21 个文件，包含 README/LICENSE/NOTICE/docs/lib/bin，无临时文件）。

## 5. 遗留与后续（未执行）

- 未执行真实 Gemini 线网 A/B、拒绝率、延迟、token 成本评测。
- 未改动用户真实 `~/.pi`、`~/.dsh`、`settings.json`、`models.json` 或凭据。
- 可选后续：在隔离 agent dir 做 `pi --offline -e` 安装验收，再考虑限额度真实模型 smoke。
