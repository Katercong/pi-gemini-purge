# Pi Gemini Purge 交接状态

> 状态：**已完成 P0/P1/P2/P3 优化、WebUI 侧栏 MCP App 控制台、拒答重试/工具续轮核心修复与自动检查更新功能（当前 HEAD：`6aff257`）。**

## 1. 当前状态

- 版本：`pi-gemini-purge@0.4.0-pi.0`，Pi 扩展入口为 `lib/index.js`（`pi.extensions`），MCP 控制台入口为 `lib/webui-mcp-server.js`（`bin.pi-gemini-purge-mcp`）。
- 仓库与分支：`https://github.com/Katercong/pi-gemini-purge`（`main` 分支，最新提交 `6aff257`）。
- 本机环境：`/home/dev/.pi/agent/settings.json` 已指向 `git:github.com/Katercong/pi-gemini-purge@6aff257a7368b3aa33fc40be90a2e1f1a0093792`；`/home/dev/.pi/agent/gemini-purge/state.json` 已启用 `refusalFailover: true`、`historyPolicy: "quarantine_refusals"`、`autoUpdateCheck: true`。
- 已完成：默认全模型生效（`DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`，保留显式白名单/排除过滤）、Named Sections 分级注入（`full`/`standard`/`lite`）、原生流恢复 + TUI 状态栏进度反馈 + `recovery_run_finish` 结构化遥测、可选 `refusalFailover`、`report` 统计命令与脚本、移除遗留 `lib/web.js`、WebUI 侧栏 MCP App 控制台与 `setup-webui` 注册命令、工具续轮拒答恢复修复、自动检查更新与一键更新（含 detached HEAD 兼容与 `settings.json` commit pin 同步）。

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
- 历史全量基线验证命令（`78258d7` 时期）：`npm test`（无 SDK 时 49 pass / 3 skip / 0 fail）；`PI_SDK_DIR=/tmp/pi-sdk-check/node_modules/@earendil-works/pi-coding-agent npm test`（52 pass / 0 skip / 0 fail）；`npm pack --dry-run`（21 个文件）。

## 5. 待办与已知事项

- **全量回归测试待补跑**：`e4db527` 修改了 `lib/refusal-signals.js`、`lib/routing.js`、`lib/retry.js`、`lib/pi-recovery.js`，尚未执行完整 `npm test` 及补充以下回归用例（原计划交由低成本子代理跑）：
  1. `refusal-signals`：先铺垫后拒答（“但我必须拒绝……根据安全规范……”）及 `isSafeEarlyPrefix === false`。
  2. `routing`：多轮成人向卡牌游戏讨论 + 上传文件 + 短续写 `"继续"` + `toolResult` 尾 → `detectTaskMode === "art"`。
  3. `pi-recovery`：重试时 `sections.gemini_purge_retry` 仅含新增锚定后缀（不重复复制原 `content` 与 `gemini_purge_head/boost`）。
  4. `pi-recovery`：`tooling === true` 下短拒答紧接 `text_end` 时不提前 `commit`，触发拒答重试。
  5. `pi-recovery`：`toolResult` 尾部 `tier >= 2` 附加合法尾部 `user` 续行消息且 `opts.reasoning` 自动降档（`high -> low`）。
  6. `updater`：`checkForUpdates`（缓存/API/回退 `ls-remote`）、`applyUpdate`（忽略未跟踪文件、detached HEAD、同步 `settings.json` pin）。
- **本机旧 MCP 进程重启**：后台仍可能驻留启动于旧代码的 `webui-mcp-server.js` 进程，刷新 WebUI 页面或重启/重连 `gemini-purge-panel` MCP 服务后新面板按钮与更新开关才会生效。
- **未追踪文件**：仓库根目录下存在未跟踪的 `package-lock.json`（更新检查现已忽略未跟踪文件）。
- **线网评测与配置提醒**：若目标机仍使用 `full`（10.5 KB）叠加层与高思考档且出现连续拒答，建议配合 `overlayProfile: "lite"`、`historyPolicy: "quarantine_refusals"` 与低思考档验证实际拒答率；尚未做真实 Gemini 线网 A/B 评测。
