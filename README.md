# pi-gemini-purge

> Pi 原生扩展（默认对全模型生效，支持可选路由过滤）：Named Sections 叠加层 + 原生流恢复引擎 + 结构化恢复遥测 + 备份回滚。
> 版本 `0.4.0-pi.0`（见 `package.json`）。

## 1. 项目简介与定位

`pi-gemini-purge` 是运行在 Pi coding agent 原生扩展 API 上的通用增强扩展，**默认对全部 provider 与全部模型生效**（`DEFAULT_PROVIDERS = ['*']`、`DEFAULT_MODELS = ['*']`），也支持通过配置精准限缩或排除路由：

- **Named Sections 叠加层**：通过 Pi 的 `context_with_system` 生命周期回调，按静态前置、动态后置顺序向系统提示注入独立的命名 section（`gemini_purge_head` / `boost` / `tail` / `probe`），支持 `full` / `standard` / `lite` 三档位，不修改用户的基础提示、工具声明与其它扩展的内容。
- **原生流恢复引擎与遥测**：包裹 `ModelRuntime.streamSimple`，在模型返回拒答、空输出、长度截断、429 限流或传输错误时，在**同一个逻辑请求**内完成无痕重试 / 续写 / 候选切换；重试期间通过 Pi TUI 底栏 `setStatus('gemini-purge', ...)` 展示进度，结束后写入 `recovery_run_finish` 遥测以支持 `report` 与 `npm run report` 统计。
- **备份与回滚**：`apply` / `revert` / `prompt set` / `rollback` 等管理操作在执行前自动创建幂等备份，支持按 ID 回滚并保留安全副本。

定位边界（**诚实声明**）：

- 本包是 Pi 扩展，不修改 Pi 宿主的二进制、不修改用户 `settings.json` / `models.json` / 模型端点。所有状态、提示词、探针、备份都落在独立数据目录。
- 离线自动化测试使用临时目录与本地回环 HTTP stub 验证协议与状态机，具体模型的拒答率与延迟仍取决于上游模型版本与配置。
- 迁移与阶段验收记录见 `docs/HANDOVER-PI.md`。

## 2. 环境要求与安装

### 2.1 环境要求

| 依赖 | 要求 |
| --- | --- |
| Node.js | `>= 22.19.0`（`package.json` 的 `engines`） |
| Pi coding agent | `1.11+`（`peerDependencies` 列出 `@earendil-works/pi-coding-agent`、`pi-ai`、`pi-agent-core`，均为 optional，宿主运行时提供） |
| 包管理/加载 | Pi 扩展加载机制：`pi install` 或 `-e` 本地开发加载 |

### 2.2 安装（Pi 包）

```bash
# 安装到 Pi（以包形式）
pi install .

# 本地开发时用 -e 直接加载扩展入口（不走安装/发布）
pi -e ./lib/index.js
```

包在 `package.json` 中通过 `pi.extensions` 声明了扩展入口 `./lib/index.js`，并注册了命令行二进制 `pi-gemini-purge`。

### 2.3 隔离测试目录用法

所有状态读写都基于“数据目录（home）”，可用 `--home` 参数或 `PI_GEMINI_PURGE_HOME` 环境变量覆盖，避免触碰真实 Pi 配置：

```bash
# 方式一：环境变量
PI_GEMINI_PURGE_HOME=/tmp/pi-purge-test node bin/pi-gemini-purge.js status

# 方式二：--home 参数
node bin/pi-gemini-purge.js --home /tmp/pi-purge-test apply
```

## 3. 核心机制

### 3.1 Named Sections 注入（`context_with_system`）

扩展在 `context_with_system` 事件中，仅当（`cfg.enabled` 且路由命中 且 `state.enabled`）时，向消息中的系统提示追加 **命名 section**，键名为：

- `gemini_purge_head`（叠加层头部）
- `gemini_purge_boost`（增强段）
- `gemini_purge_tail`（尾部约束段）
- `gemini_purge_probe`（探针段，仅在探针启用且未过期时存在；默认 TTL 30 分钟）

（重试 / 续写时追加的 section 分别为 `gemini_purge_retry` / `gemini_purge_continue`。真实 Pi 1.11 SDK 要求 section 名称使用下划线命名。）

注入方式是把 section 合并进系统消息已有的 `sections` 对象（以 `gemini_purge_<kind>` 为键），因此工具声明（`toolsAdded` / `toolsRemoved`）与其它扩展的 section 保持原样。内容来源是数据目录下的 `prompt-inject.md`（默认内容见 `lib/core.js` 的 `DEFAULT_PROMPT`）。**未命中路由时不注入、不改写任何消息。**

### 3.2 `before_provider_request` 钩子

该钩子只做两件事：路由命中且启用时，若出站 payload 中的 `model` 字段带有 `antiAuditPrefix`（默认 `防外审截断-`）前缀且去掉前缀后的模型在 registry 中存在，则把 `model` 改写为去前缀后的真实模型 ID。**不修改 payload 的其它内容与工具 schema**，也不改写非 Gemini 路由的请求。

### 3.3 可逆的 `ModelRuntime.streamSimple` 包装

扩展在 `session_start` / `before_agent_start` / `model_select` 时调用 `attach()`，对 `ctx.modelRegistry.runtime.streamSimple` 做**幂等**包装：

- 包装函数共享 `Symbol.for('pi-gemini-purge.runtimeWrapperState')` 标记的包装链状态（不再使用 `runtime.__piGeminiPurgeWrapper`）：支持幂等 `attach`、热重载、多实例下的晚到 shutdown，以及与第三方 wrapper 共存（链式调用并保持可逆还原）。
- 仅当路由命中且状态启用、provider 存在时，把请求交给 `streamPiRecovery`；否则**原样调用** `oldStream`。
- `session_shutdown` 时调用 `restore()`：仅当 `runtime.streamSimple` 仍是本扩展的包装函数时才还原为原方法，不会撤掉其它扩展的包装。

该包装是“可逆”的：还原逻辑保留原 `streamSimple` 引用，并在卸载时清理；但注意它依赖宿主在热重载时保留同一 runtime 对象，若宿主替换了 `streamSimple` 则可能失效（见 `lib/pi.js` 注释）。

### 3.4 两阶段 Commit Gate 与流恢复（429 Failover）

`lib/pi-recovery.js` 的 `streamPiRecovery` 用 **Commit Gate** 决定何时向 Pi 消费者提交首个有效输出：

- **未提交阶段**：事件先进入缓冲区，对累计文本做拒答检测。一旦检测到拒绝（`looksLikeRefusal` / `isEarlyRefusal`）且还有重试帧，则**丢弃本次尝试、发起重试**，对消费者不暴露任何拒绝文本。
- **提交阶段**：当文本达到“安全早期前缀”（`isSafeEarlyPrefix`，默认 `earlyFlushChars=200`）或工具调用出现时，才把已缓冲事件一次性 `commit` 并开始流式输出。提交后不再因拒答回退（避免已流出的文本被撤回）。
- **重试帧**：`framesFor` 生成的重试帧配合 `prepareFrame` 构造重试请求；重试次数受 `retryMax` 上限约束（默认 3，范围 0–4）。
- **429 Failover 与可选 Refusal Failover**：遇到限流错误（`isRateLimitError`）且 `rateLimitFailover` 开启时自动切换未冷却候选模型（最多 3 次）；开启 `refusal-failover on` 时，第 2 轮及以上拒答重试亦可切换同 provider 备用候选模型。
- **传输错误重试**：`transportErrorCode` 命中且未提交时最多重试 2 次。
- **长度续写**：`stopReason === 'length'` 且无工具调用时，按 `maxContinuations` 续写（默认 2，上限 2），并把 `maxTokens` 翻倍（上限 16384）。
- **TUI 状态反馈与结构化遥测**：重试/续写/切换期间通过 `ctx.ui.setStatus('gemini-purge', ...)` 展示非侵入式进度，流结束时还原状态栏并写入 `recovery_run_finish`（含 `outcome`、`durationMs`、`strategies`、`delivery`）。

每次重试 / failover / 续写都会写入 `pi_retry`（含 `strategy`、`tier`）并在结束时写入 `recovery_run_finish` 审计记录，可用 `pi-gemini-purge report` 或 `npm run report` 汇总。

## 4. 路由匹配与默认配置

路由由 `matchModel` 决定，规则按顺序为：

1. `excludePresets` 命中则排除；
2. provider 或 model 为空时，仅当 `includeWhenUnknown: true` 才匹配；
3. provider 命中 `excludeProviders` 或**未命中** `providers` 任一 token 则排除；
4. model 命中 `excludeModels` 或**未命中** `models` 任一 token 则排除。

匹配语义（已收紧，避免误命中）：

- **默认全模型生效**：`DEFAULT_PROVIDERS = ["*"]`、`DEFAULT_MODELS = ["*"]`（匹配所有非空 provider 与 model）。如需恢复仅对 Gemini 生效，可显式传入 `{ providers: GEMINI_PROVIDERS, models: GEMINI_MODELS }`，或使用 `excludeProviders` / `excludeModels`（例如 `{ excludeProviders: ["deepseek"] }`）排除特定路由。
- **provider**：token 不含 `*` 时为大小写不敏感的**精确匹配**（不误命中 `xgoogle` / `google-mirror`）；含 `*` 时按通配符匹配（`^...$`）。
- **model**：token 不含 `*` 时为**边界分段匹配**并排除 `not-` / `non-` / `no-` 否定前缀；含 `*` 时按通配符匹配。

默认配置（`normalizeConfig` + `STATE_DEFAULTS`）：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled`（配置） | `true` | 扩展总开关 |
| `providers` | `["*"]` | provider 精确 / 通配符白名单（`GEMINI_PROVIDERS` 常量保留供限缩） |
| `models` | `["*"]` | model 边界分段 / 通配符白名单（`GEMINI_MODELS` 常量保留供限缩） |
| `excludeProviders` / `excludeModels` / `excludePresets` | `[]` | 排除列表 |
| `includeWhenUnknown` | `false` | 选择信息缺失时是否允许 |
| `minMaxTokens`（配置） | `null` | 状态中 `minMaxTokens` 默认 `4096`，用作 `maxTokens` 下限 |
| `antiAuditPrefix` | `防外审截断-` | 仅用于 `before_provider_request` 去前缀 |

状态默认值（`STATE_DEFAULTS`，存于 `<home>/state.json`）：`enabled: true`、`boost: true`、`injectPosition: "head"`、`overlayProfile: "full"`、`refusalRetry: true`、`retryMax: 3`、`maxContinuations: 2`、`minMaxTokens: 4096`、`suppressOtherPurge: true`、`emptyRetry: true`、`rateLimitFailover: true`、`refusalFailover: false`、`roleplayCleanContext: "on_retry"`、`thinkingSteering: true`，其余枚举默认 `off` / `keep`。

### 数据目录

默认数据目录为 `~/.pi/agent/gemini-purge`（受 `PI_CODING_AGENT_DIR` / `PI_HOME` 影响），可用下方任一方式覆盖：

- 环境变量 `PI_GEMINI_PURGE_HOME`；
- CLI 参数 `--home <path>`。

目录内容：`state.json`（状态）、`prompt-inject.md`（叠加层提示词）、`probe.json`（探针）、`last-assembly.json`（最近一次装配记录）、`audit.jsonl`（审计日志）、`backups/`（备份目录）。

## 5. `/gemini-purge` 斜杠命令与 `pi-gemini-purge` CLI 完整速查表

`/gemini-purge <command>` 与 `pi-gemini-purge <command>` 共用同一套管理命令实现（`lib/pi-management.js` 的 `executeManagement`）。CLI 在 `--home` 之外的所有参数原样透传，输出为 JSON；失败时退出码为 `2`。

### 5.1 基础与状态

| 命令 | 作用 |
| --- | --- |
| `status` | 输出包名/版本、home、状态、提示词是否自定义、备份数量与字节数、探针、路由配置、冷却快照、最近装配、自检层级与总体结论 |
| `selfcheck` | 与 `status` 同实现，返回自检结果（`layers`、`overall`、`ok`） |
| `version` / `--version` / `-v` | 输出包名与版本（JSON） |
| `help` / `--help` / `-h` | 输出用法字符串 |
| `apply` / `enable` | 创建 `before-apply` 备份，写入默认提示词（若尚不存在），设置 `enabled: true` 并记录 `appliedAt` |
| `revert` / `disable` | 创建 `before-revert` 备份，设置 `enabled: false`，保留提示词、参数与备份 |
| `clear-cooldowns` | 清空当前会话的模型冷却记录并写审计 |

### 5.2 调优开关（布尔）

所有布尔开关格式为 `<name> on|off|status`（无参数或 `status` 时查询，`on`/`off` 时写入并审计）：

| 命令 | 对应状态键 | 含义 |
| --- | --- | --- |
| `boost` | `boost` | 是否注入增强段（boost） |
| `retry` | `refusalRetry` | 拒答后是否重试 |
| `suppress` | `suppressOtherPurge` | 重试时是否清理其它 purge 残留 |
| `empty-retry` | `emptyRetry` | 空输出是否重试 |
| `failover` | `rateLimitFailover` | 429 限流时是否切换候选模型 |
| `refusal-failover` | `refusalFailover` | 第 2+ 轮拒答重试时是否允许切换备用候选模型（默认 `off`） |
| `thinking-steering` | `thinkingSteering` | 是否启用 thinking steering 开关（状态值） |

### 5.3 数值与位置

| 命令 | 范围 / 取值 | 说明 |
| --- | --- | --- |
| `retry-max [0-4|off|status]` | 0–4 整数（`off` = 0） | 最大重试帧数（默认 3） |
| `continue-max [0-2|off|status]` | 0–2 整数（`off` = 0） | 最大续写次数（默认 2） |
| `min-tokens [0-65536|off|status]` | 0–65536 整数（`off` = 0） | `maxTokens` 下限（默认 4096） |
| `inject [head|tail|both|status]` | `head`/`tail`/`both` | 叠加层注入位置（默认 `head`） |
| `retry max ...` | 等价于 `retry-max ...` | 兼容写法 |

### 5.4 枚举开关

格式：`<name> <value|status>`（无参数或 `status` 查询）。

| 命令 | 允许值 |
| --- | --- |
| `profile` | `full` / `standard`（工具续回合省去重复 boost） / `lite`（紧凑版 `LITE_PROMPT`，约 1.4 KiB） |
| `clean-context` | `off` / `on_retry` / `always` |
| `rescue` | `off` / `on_retry` |
| `reframe` | `off` / `on_retry` / `on_blocked` |
| `history-policy` | `keep` / `quarantine_refusals` / `narrow_on_retry` |
| `roleplay-preflight` | `off` / `on` |
| `reasoning-salvage` | `off` / `roleplay_only` |
| `transport-continuation` | `off` / `roleplay_only` |
| `anti-audit` | 仅 `off`（native models only；传其它值报错） |

### 5.5 提示词、探针与备份

| 命令 | 作用 |
| --- | --- |
| `prompt show` | 显示当前提示词全文、是否自定义与字节数 |
| `prompt path` | 显示 `<home>/prompt-inject.md` 路径 |
| `prompt set <file>` | 从文件写入自定义提示词（先创建 `before-prompt-set` 备份） |
| `prompt reset` | 写回 `DEFAULT_PROMPT` + 换行（先创建 `before-prompt-reset` 备份） |
| `probe new` / `probe create` | 生成新探针（TTL 30 分钟） |
| `probe status` | 查看当前探针 |
| `probe clear` | 清除探针并审计 |
| `backup [label]` | 手动创建备份，label 截断至 120 字符 |
| `backups` / `usage` | 列出备份摘要（数量、字节数、人类可读大小） |
| `rollback <id> [--with-prompt]` | 校验并回滚到指定备份；回滚前自动创建 `before-rollback:<id>` 安全备份；`--with-prompt` 一并恢复提示词 |
| `prune --keep N` | 只保留最新 N 个备份（N ≥ 1） |
| `audit [--limit N]` | 读取最近审计条目，默认 20 条；`--limit N` 支持 1–500 的整数 |
| `report [--days N]` | 汇总 `recovery_run_finish` 恢复率、模型与模式分布（`--days` 1–3650）；亦可用 `npm run report` |
| `import-dsh <file|dir>` | 从旧 DSH 导出的 `state.json` / `prompt-inject.md` 或目录导入配置，导入前创建 `before-import-dsh` 安全备份 |
| `setup-webui [--scope global\|project] [--cwd <dir>] [--remove] [--dry-run]` | 向 `mcp.json`（默认全局 `~/.pi/agent/mcp.json`，支持 `PI_CODING_AGENT_DIR` / `PI_HOME`）写入或移除 `gemini-purge-panel` stdio MCP 配置，用于启用 `pi-codex-webui` 左上侧栏控制台面板 |

### 5.6 `pi-codex-webui` 侧栏控制台

插件自带 `pi-webui.json`、`webui/panel.html` 与 `lib/webui-mcp-server.js`（MCP App 沙箱面板，无外部依赖），可直接注册在 `pi-codex-webui` 左上侧栏「定时任务」下方。

在其他已安装 `pi-gemini-purge` 的机器上，执行一次即可完成 MCP 注册（保留已有其他 `mcpServers`）：

```bash
# 全局启用（写入 ~/.pi/agent/mcp.json）
pi-gemini-purge setup-webui

# 仅针对当前项目启用（写入 <cwd>/.pi/mcp.json，需在 WebUI 信任项目）
pi-gemini-purge setup-webui --scope project --cwd /path/to/workspace

# 预览将要写入的内容 / 卸载注册
pi-gemini-purge setup-webui --dry-run
pi-gemini-purge setup-webui --remove
```

完成后刷新 WebUI 页面即可看到 **Gemini Purge** 入口（概览、调优、提示词、遥测、快照/审计）。

## 6. 本地离线测试说明

```bash
npm test    # 等价于 node --test tests/*.test.mjs
```

测试特点：

- 使用隔离临时目录（`os.tmpdir()` 下 `mkdtemp`）与本地回环 HTTP stub（`127.0.0.1`），**不触碰真实用户配置与真实模型端点**。
- 本地离线套件包含：`tests/pi-format.test.mjs`、`tests/pi-recovery.test.mjs`、`tests/pi-lifecycle.test.mjs`、`tests/pi-management.test.mjs` 与 `tests/pi-runtime.test.mjs`。
- 前四者为离线单元 / 生命周期 / 管理测试；`tests/pi-runtime.test.mjs` 是真实 Pi SDK 集成测试，SDK 路径通过 `PI_SDK_DIR` 或本地已安装的 `@earendil-works/pi-coding-agent` 自动解析（不再硬编码 Windows 路径）。
- 未安装 Pi SDK 且未设置 `PI_SDK_DIR` 时，真实 SDK 集成测试可能因找不到模块而失败；这不影响离线单元测试。

不要用本地 stub 的“拒绝 → 重试成功”结果推断真实 Gemini 的拒绝率或成功率。

## 7. 许可协议

- 本项目以 **MIT License** 发布，见 `LICENSE`。
- 第三方代码/设计来源声明见 `NOTICE.md`。

---

## 附录：导出与文件索引

- `lib/index.js`：Pi 扩展入口，导出 `applyPi` / `apply` 与默认导出。
- `lib/pi.js`：Pi 生命周期、named sections 注入、`streamSimple` 可逆包装、斜杠命令注册。
- `lib/pi-recovery.js`：`PiEventStream`、`PiAccumulator`、`streamPiRecovery`（Commit Gate 流恢复）。
- `lib/pi-format.js`：Pi 消息 ↔ 请求视图转换与请求清洗。
- `lib/pi-management.js`：`/gemini-purge` 与 CLI 共用管理命令实现。
- `lib/core.js`：配置 / 状态 / 存储 / 路由 / 提示词 / 备份 / 自检 / 审计。
- `lib/recovery-telemetry.js` & `scripts/recovery-report.mjs`：恢复运行遥测与命令行统计报告。
- `lib/routing.js`、`lib/retry.js`、`lib/rewrite.js`、`lib/turn-tail.js`、`lib/roleplay-recovery.js`：路由候选规划、重试帧与拒答检测、改写与续写策略、回合尾部策略。
- `lib/webui-mcp-server.js`、`webui/panel.html`、`pi-webui.json`：`pi-codex-webui` 侧栏 MCP App 控制台面板与本地 stdio MCP 桥接服务。
- `bin/pi-gemini-purge.js`：CLI 入口。

`package.json` 的 `files` 声明包含：`lib/**`、`bin/**`、`webui/**`、`pi-webui.json`、`scripts/recovery-report.mjs`、`README.md`、`LICENSE`、`NOTICE.md`、`docs/**`（已移除遗留未用的 `lib/web.js`）。
