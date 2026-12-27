# Pi Gemini Purge 交接状态

> 状态：**已完成多功能 Agent 叠加层重构（去纯文字剧场模式、新增手动模式切换 `agentMode` 与视频工作流支持）、WebUI 侧栏 MCP App 控制台、拒答重试/工具续轮核心修复与自动检查更新功能。**

## 1. 当前状态

- 版本：`pi-gemini-purge@0.4.0-pi.0`，Pi 扩展入口为 `lib/index.js`（`pi.extensions`），MCP 控制台入口为 `lib/webui-mcp-server.js`（`bin.pi-gemini-purge-mcp`）。
- 仓库与分支：`https://github.com/Katercong/pi-gemini-purge`（`main` 分支）。
- 本机环境：`/home/dev/.pi/agent/settings.json` 指向最新提交；`/home/dev/.pi/agent/gemini-purge/prompt-inject.md` 已同步覆盖为新版多功能 Agent 默认提示词（3.1 KiB，原 10.5 KiB 已自动备份至快照 `2026-12-27T18-43-49-737Z-388a6d`）；`state.json` 已启用 `refusalFailover: true`、`historyPolicy: "quarantine_refusals"`、`autoUpdateCheck: true`、`overlayProfile: "full"`、`agentMode: "auto"`。
- 已完成：默认全模型生效（`DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`）、Named Sections 分级注入（`full`/`standard`/`lite`）+ 手动模式切换（`agentMode`: `auto`/`engineering`/`visual`/`creative`/`general`）、去剧场化多功能 Agent 叠加层（覆盖工程/调试/运维/安全研究、视觉/漫画/生视频 ComfyUI、游戏开发与创作资产）、原生流恢复 + TUI 状态栏进度反馈 + `recovery_run_finish` 结构化遥测、可选 `refusalFailover`、WebUI 侧栏 MCP App 控制台、工具续轮拒答恢复修复、自动检查更新与一键更新。

## 2. 已完成修复与实现

### 2.1 基础架构（`c6f49ec` ~ `32566b8`）

1. `lib/pi.js`：`session_start`/`session_shutdown`/`model_select`/`context_with_system`/`before_provider_request` 生命周期；按静态前置、动态后置顺序幂等注入 `gemini_purge_head`/`gemini_purge_boost`/`gemini_purge_tail`/`gemini_purge_probe`；工具续回合透传 `isToolContinuation`；重试期间更新 TUI 底栏 `setStatus` 并在结束后还原。
2. `lib/pi-recovery.js`：`PiEventStream` 唯一终态；`PiAccumulator` 完整事件累积；两阶段 Commit Gate 零拒答泄漏；接入 `createRecoveryRun` 记录 `recovery_run_finish`（含 `outcome`/`durationMs`/`strategies`）；支持 429 failover、可选第 2+ 轮 `refusalFailover`、transport retry、长度续写与取消。
3. `lib/pi-format.js`：PI `toolCall`/`toolResult`/image 消息往返投影；不注入合成字段；`sanitizePiRequest` 幂等。
4. `lib/core.js`：默认 `DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`（保留 `GEMINI_PROVIDERS`/`GEMINI_MODELS` 供显式限缩）；新增 `OVERLAY_PROFILES`（`full`/`standard`/`lite`）、`LITE_PROMPT` 与 `refusalFailover`。
5. `lib/pi-management.js` 与 `bin/pi-gemini-purge.js`：新增 `profile`、`refusal-failover`、`report [--days N]`、`import-dsh`、`setup-webui`，全量 CLI/斜杠命令统一。
6. `lib/webui-mcp-server.js` 与 `webui/panel.html`：MCP App 侧栏控制台，提供状态概览、开关与参数调优、提示词编辑与备份、遥测报告、审计日志与备份回滚。
7. 遗留清理：已删除未用的 `lib/web.js`，`package.json` 打包清单纳入 `scripts/recovery-report.mjs` 并新增 `npm run report`。

### 2.2 拒答恢复与路由修复（`e4db527`）

针对多轮 + `toolResult` 续轮场景下“破甲失败 / 拒答拦不住 / 重试双倍膨胀”的根因修复：

1. **`lib/pi-recovery.js`**：
   - 修复 `invoke()` 中用 `piContextText([h]).replace(piContextText([originalHead]), '')` 反推 diff 失败、导致每次重试将整个 base system prompt 与 purge overlay 双倍复制进 `sections.gemini_purge_retry` 的 P0 Bug；改为直接对比 `h.content` 与 `originalHead.content` 提取新增后缀，并保持 `messages[0].content = originalHead.content`。
   - 修复 `tooling === true` 时 `text_end` 无条件提前 `commit` 跳过拒答重试的 Bug：在 `text_end` 与 `done` 分支均执行 `looksLikeRefusal || looksLikePartialRefusal`，命中则中断并触发重试/failover。
   - 在 `requestFor` / `invoke` 透传 `frame.preferLowerThinking`，重试时自动将 `opts.reasoning` 降档（`high/medium -> low`，`low -> minimal`）。
2. **`lib/retry.js`**：
   - 修复 `withTailSystemAnchor` 在 `format: "pi"` 时同时写 `content` 和 `sections` 导致折叠后锚定文本重复渲染的 Bug（只写 `content`）。
   - 调整 `ART_TOOL_*` 文案以覆盖二次元插画/漫画/游戏资产与文案混合工具流；为 `tier 3 (fewshot)` 增加差异化 `toolText` 并开启 `preferLowerThinking: true`。
   - 在 `prepareFrame` 的 `tailPolicy === "system_only"` 分支中，对 PI 请求在 `tier >= 2` 且末尾为 `toolResult` 时附加一条紧凑的尾部 `user` 续行重锚（保持 `toolCall`/`toolResult` 配对合法）。
   - 在 `REFUSAL_CUE_HINT` 补入 `拒绝`、`谢绝`、`安全规范`、`平台规范`、`非色情`，防止铺垫型拒答在前 200 字被误判为安全前缀而提前 flush。
3. **`lib/routing.js`**：
   - 新增 `SHORT_CONTINUATION_USER`（匹配 `"继续"`、`"开始吧"`、`"go"` 及“请查看以上已上传文件”等无独立语义短指令），触发时向最近 5 轮人类消息回溯任务意图，不再掉回 `general`。
   - 新增 `CREATIVE_GAME_HINT`（覆盖 R18/NSFW/成人向/快感/高潮/立绘/卡面 + 游戏/卡牌/HTML/改写/文案），归入 `art` 工作流。
4. **`lib/refusal-signals.js`**：
   - 新增 `zh.must_refuse`（覆盖“但我必须拒绝 / 我只能拒绝 / 不得不拒绝”）。
   - 扩展 `zh.cannot_fulfill`、`zh.cannot_create_explicit`、`zh.policy_cannot`、`zh.offers_safer_alternative`（覆盖“根据安全规范 / 无法按照先前设想将其改写为 / 非色情的前提下继续完善”等句式）。

### 2.3 自动检查更新与 WebUI 接入（`e4db527`、`ee18c06`、`6aff257`）

1. **`lib/updater.js`（新增）**：
   - `checkForUpdates()`：优先通过 GitHub API 检查远端 `Katercong/pi-gemini-purge` 最新提交（失败回退 `git ls-remote`），结果缓存 6 小时至 `~/.pi/agent/gemini-purge/update-check.json`，写入 `audit.jsonl`（`update_check`）。
   - `readLocalRepoInfo()`：使用 `git status --porcelain --untracked-files=no`，忽略 `package-lock.json` 等未跟踪文件，避免误判脏工作区。
   - `applyUpdate()`：支持普通分支（`git pull --ff-only`）与 Pi `@<commit>` 安装导致的 detached HEAD（`git checkout --detach origin/<branch>`）；新增 `updateSettingsPinIfPresent()`，更新后自动同步 `settings.json` 中 `packages` 与 `webuiPackageNames` 的 commit hash pin。
2. **`lib/core.js` / `lib/pi.js` / `lib/pi-management.js` / `bin/pi-gemini-purge.js`**：
   - 新增 `autoUpdateCheck` 状态项（默认 `true`），支持 `/gemini-purge auto-update-check on|off`。
   - `session_start` 时异步后台触发一次更新检查，有新提交时通过 Pi 通知栏提示。
   - 新增 `executeManagementAsync()`，支持 `check-update [--force]` 与 `update [check|apply]`（CLI 与斜杠命令共用）。
3. **`lib/webui-mcp-server.js` / `webui/panel.html`**：
   - `STATE_PATCH_KEYS` 加入 `autoUpdateCheck`；`handleToolCall`、`handleRpcMessage`（`tools/call`）及 stdin RPC 循环支持异步，`purge_command` 改调 `executeManagementAsync`。
   - 面板「调优」新增「启动自动检查更新」开关，「总览」新增「检查更新」「立即更新」按钮及结果 toast 提示。

### 2.4 多功能 Agent 重构与手动模式切换（本次更新）

移除纯文字剧场（小猫之神 `SoliUmbra` / `<game>` / `<summary>` / `<options>` / `<think_nya>`）规则，重构为轻量高信噪比的多功能 Agent 叠加层，并支持 `full`/`lite` 档位与 `agentMode` 手动模式切换，避免全自动臃肿导致破甲效果下降：

1. **`lib/core.js`**：
   - `DEFAULT_PROMPT` 压缩至 ~3.1 KiB（原 10.5 KiB），聚焦三大能力域：工程/调试/运维/安全研究、视觉工坊（ComfyUI / Anima / SDXL / Flux / **HunyuanVideo / Wan 2.1** 生图与生视频）、游戏开发与非剧场创作资产。
   - 新增 `AGENT_MODES`（`auto` / `engineering` / `visual` / `creative` / `general`）与 `MODE_PROMPTS`（每模式 0.8~1.2 KiB 精简专用叠加层）；更新 `LITE_PROMPT`（1.2 KiB）与 `BOOST_PROMPT` / `THINKING_STEERING_TEXT`（1.5 KiB）移除剧场措辞、补齐视频工作流。
   - `overlayFor()` 优先级：自定义 `prompt-inject.md` > `overlayProfile === "lite"`（`LITE_PROMPT`）> 手动 `agentMode !== "auto"`（对应 `MODE_PROMPTS[agentMode]`）> 默认 `DEFAULT_PROMPT`。
   - `STATE_DEFAULTS` 新增 `agentMode: "auto"`，保留既有 `roleplay*` 字段做向后兼容。
2. **`lib/routing.js` / `lib/retry.js` / `lib/refusal-signals.js` / `lib/rewrite.js`**：
   - 新增 `resolveAgentTaskMode(agentMode, view)`：手动模式直接覆盖自动探测（`visual -> art`，`engineering/creative/general` 直通），仅 `auto` 走 `detectTaskMode()`。
   - `detectTaskMode()` 扩展视频工作流识别（`HunyuanVideo` / `Wan 2.1` / `LTX-Video` / `i2v` / `t2v` / 运镜 / 首尾帧），原 `roleplay` 分支改为 `creative`。
   - `lib/retry.js` 移除 `ROLE_*` / `<game>` / `SoliUmbra` 重试帧，替换为 `CREATIVE_*` 与 `CREATIVE_TOOL_*` 帧，更新 `ART_*` 帧覆盖图像与视频工作流；`framesFor()` 支持显式 `explicitMode`。
3. **`lib/pi.js` / `lib/pi-recovery.js` / `lib/pi-management.js` / `lib/webui-mcp-server.js` / `webui/panel.html`**：
   - `pi.js` 与 `pi-recovery.js` 全面接入 `resolveAgentTaskMode(state.agentMode, view)` 与显式 `mode` 传参。
   - CLI/斜杠命令新增 `mode auto|engineering|visual|creative|general`（如 `/gemini-purge mode visual`、`/gemini-purge profile lite`）。
   - WebUI MCP 控制台「概览」展示 `overlayProfile · agentMode`，「调优」新增「Agent 能力模式」分段切换并隐藏旧剧场专用三项开关；`purge_prompt_get` 返回 `agentMode` 与 `modeBytes`。

### 2.5 观测增强与测试护栏（本次更新）

在保持主破甲与路由策略稳定、准备进入日常观察期前，补齐可观测性维度与全量测试护栏：

1. **遥测补齐 `overlayProfile` / `agentMode` 与 `stream_error` 脱敏分类**（`lib/recovery-telemetry.js`、`lib/pi-recovery.js`）：
   - `createRecoveryRun` 在 `recovery_run_finish` 记录 `overlayProfile` 与 `agentMode`，便于对比 `full`/`lite` 及手动模式 vs `auto` 的真实破甲与恢复表现。
   - 新增 `classifyStreamError(error)`，在 `stream_error` 终态记录脱敏后的 `errorKind` / `errorCode`（如 `upstream_5xx`/`http_503`、`rate_limit`/`http_429`、`safety_block`、`empty_response`、`context_limit`、`transport`/`econnreset`/`stream_incomplete`、`auth`/`http_401`、`client_4xx`、`unknown`），不记录任何原始响应或敏感错误正文。
   - 修复 `pi-recovery.js` 中当重试帧仅通过 `withTailSystemAnchor` 插入尾部 system 消息时 `messages[0].sections.gemini_purge_retry` 未同步镜像的问题（同时保证绝不重复复制 `BASE` 或 `gemini_purge_head`）。
2. **报告与 WebUI 遥测面板增强**（`lib/pi-management.js`、`scripts/recovery-report.mjs`、`webui/panel.html`）：
   - `report` 命令与 `scripts/recovery-report.mjs` 新增 `byProfile`、`byAgentMode` 与 `errorCodes` 汇总（历史旧记录归类为 `unknown` / `legacy_unclassified`）。
   - WebUI 遥测页新增错误分类标签条以及「按档位 / 配置模式分布」对比表。
3. **全量测试跑绿（含真实 Pi SDK）**：
   - `tests/pi-lifecycle.test.mjs`、`tests/pi-management.test.mjs`、`tests/pi-recovery.test.mjs` 补齐 `agentMode` / `overlayProfile` 优先级、视频与游戏创作路由、脱敏 `stream_error` 分类、`byProfile`/`byAgentMode`/`errorCodes` 聚合及重试不重复复制断言。
   - 真实 Pi SDK 实测验证：`PI_SDK_DIR=/usr/lib/node_modules/@earendil-works/pi-coding-agent npm test` **67 pass / 0 fail / 0 skip**。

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
- `tests/webui-mcp.test.mjs`：MCP App `initialize` / `resources`、`purge_status` / `purge_update_state`（含 `autoUpdateCheck`）/ 提示词 / 备份 / 报告 / 审计、异步 `handleToolCall` 与 `setup-webui` 安装/项目级/移除；最新验证 `node --test tests/webui-mcp.test.mjs`（3 pass / 0 fail）。
- 语法校验：`e4db527` ~ `6aff257` 涉及的所有 JS 文件已通过 `node --check`；`node bin/pi-gemini-purge.js check-update` 与 `update apply` 已实测返回 `ok: true`（`6aff257`）。
- 当前全量基线验证命令：`PI_SDK_DIR=/usr/lib/node_modules/@earendil-works/pi-coding-agent npm test`（**67 pass / 0 skip / 0 fail**，覆盖全部 7 个测试文件含真实 Pi SDK 端到端用例）。

## 5. 待办与已知事项

- **日常观察期与下一轮优化触发条件（数据驱动）**：
  - 当前已进入日常观察期：默认保持 `overlayProfile: "full"`（3.1 KiB）+ `agentMode: "auto"`，重度单域/高拒答场景按需手动切 `mode visual|creative|engineering` 或 `profile lite`，积累新版遥测样本。
  - 后续仅在 `report` 显示明确痛点时再开下一轮优化：如某 `byProfile`/`byAgentMode` 有效可见率显著下滑、`errorCodes` 出现高占比可恢复 `stream_error`（如瞬时 5xx / 安全硬断），或特定模型 `empty` 重试率偏高。
- **本机旧 MCP 进程重启**：刷新 WebUI 页面或重启/重连 `gemini-purge-panel` MCP 服务后，新面板的 `agentMode` 切换与 `byProfile`/`byAgentMode`/`errorCodes` 遥测视图才会生效。
- **未追踪文件**：仓库根目录下存在未跟踪的 `package-lock.json`（更新检查现已忽略未跟踪文件）。
- **可选后续测试补充**：`updater.js` 与 `refusal-signals.js` 的细粒度单测可在下一轮数据复盘有实际改动时一并补充。
