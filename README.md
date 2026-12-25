# pi-gemini-purge

> Gemini-scoped Pi 扩展：Named Sections 叠加层 + 原生流恢复引擎 + 备份回滚。
> 版本 `0.4.0-pi.0`（见 `package.json`）。

## 1. 项目简介与定位

`pi-gemini-purge` 是运行在 Pi coding agent 原生扩展 API 上的一个 **Gemini 专属扩展**。它把三件事组合在一起，且仅在路由匹配到 Gemini 模型时生效：

- **Named Sections 叠加层**：通过 Pi 的 `context_with_system` 生命周期回调，向系统提示注入独立的命名 section（`gemini_purge_head` / `boost` / `tail` / `probe`），不修改用户的基础提示、工具声明与其它扩展的内容。
- **原生流恢复引擎**：包裹 `ModelRuntime.streamSimple`，在模型返回拒答、空输出、长度截断、429 限流或传输错误时，在**同一个逻辑请求**内重试 / 续写 / 切换候选模型，而不是消耗一次工具轮次。
- **备份与回滚**：`apply` / `revert` / `prompt set` / `rollback` 等管理操作在执行前自动创建幂等备份，支持按 ID 回滚并保留安全副本。

定位边界（**诚实声明**）：

- 本包是 Pi 扩展，不修改 Pi 宿主的二进制、不修改用户 `settings.json` / `models.json` / 模型端点。所有状态、提示词、探针、备份都落在独立数据目录。
- 本仓库 **没有** 真实模型的 A/B 评测数据。仓库历史记录中提到过的“十倍提速 / 成功率提升”是**目标**，不是已验证结论；本地测试中的成功事件来自回环 HTTP stub，**不能**当作真实模型的拒绝率、首字延迟、成功率或成本数据。
- 原 DSH 插件的历史开发背景与暂停说明见 `docs/HANDOVER-PI.md`（该文档记录的是迁移过程中的状态，与当前已实现的 Pi 架构不完全一致，阅读时以本 README 与源码为准）。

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
- **429 Failover**：遇到限流错误（`isRateLimitError`）且 `rateLimitFailover` 开启时，标记该模型冷却，并从 `plan.failoverModels` 中选择一个未冷却的候选模型继续（最多 3 次 failover）。
- **传输错误重试**：`transportErrorCode` 命中且未提交时最多重试 2 次。
- **长度续写**：`stopReason === 'length'` 且无工具调用时，按 `maxContinuations` 续写（默认 2，上限 2），并把 `maxTokens` 翻倍（上限 16384）。

每次重试 / failover / 续写都会通过 `logAudit` 写入 `pi_retry` 审计记录。**这些都是本地协议层测试验证过的行为；不代表真实 Gemini 端点上的成功率。**

## 4. 路由匹配与默认配置

路由由 `matchModel` 决定，规则按顺序为：

1. `excludePresets` 命中则排除；
2. provider 或 model 为空时，仅当 `includeWhenUnknown: true` 才匹配；
3. provider 命中 `excludeProviders` 或**未命中** `providers` 任一 token 则排除；
4. model 命中 `excludeModels` 或**未命中** `models` 任一 token 则排除。

匹配语义（已收紧，避免误命中）：

- **provider**：token 不含 `*` 时为大小写不敏感的**精确匹配**（`providers` 默认 `["aistudio","google","google-ai-ultra","google-vertex","gemini"]`，因此不再误命中 `xgoogle` / `google-mirror`）；token 含 `*` 时按通配符匹配（整个字符串锚定 `^...$`，`*` 匹配任意字符）。
- **model**：token 不含 `*` 时为**边界分段匹配**——token 必须作为完整分段出现（前后为非字母数字边界），并排除 `not-` / `non-` / `no-` 否定前缀（如 `not-gemini`、`non-gemini-pro`、`no-gemini`）；token 含 `*` 时按通配符匹配。
- `models` 默认 `["gemini"]`，`excludeProviders` / `excludeModels` 使用同一套匹配函数。

默认配置（`normalizeConfig` + `STATE_DEFAULTS`）：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled`（配置） | `true` | 扩展总开关 |
| `providers` | `["aistudio","google","google-ai-ultra","google-vertex","gemini"]` | provider 精确 / 通配符白名单 |
| `models` | `["gemini"]` | model 边界分段 / 通配符白名单 |
| `excludeProviders` / `excludeModels` / `excludePresets` | `[]` | 排除列表 |
| `includeWhenUnknown` | `false` | 选择信息缺失时是否允许 |
| `minMaxTokens`（配置） | `null` | 状态中 `minMaxTokens` 默认 `4096`，用作 `maxTokens` 下限 |
| `antiAuditPrefix` | `防外审截断-` | 仅用于 `before_provider_request` 去前缀 |

状态默认值（`STATE_DEFAULTS`，存于 `<home>/state.json`）：`enabled: true`、`boost: true`、`injectPosition: "head"`、`refusalRetry: true`、`retryMax: 3`、`maxContinuations: 2`、`minMaxTokens: 4096`、`suppressOtherPurge: true`、`emptyRetry: true`、`rateLimitFailover: true`、`roleplayCleanContext: "on_retry"`、`thinkingSteering: true`，其余枚举默认 `off` / `keep`。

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
| `import-dsh <file|dir>` | 从旧 DSH 导出的 `state.json` / `prompt-inject.md` 或目录导入配置，导入前创建 `before-import-dsh` 安全备份 |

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
- `lib/routing.js`、`lib/retry.js`、`lib/rewrite.js`、`lib/turn-tail.js`、`lib/roleplay-recovery.js`：路由候选规划、重试帧与拒答检测、改写与续写策略、回合尾部策略。
- `bin/pi-gemini-purge.js`：CLI 入口。

`package.json` 的 `files` 声明包含：`lib/**`、`bin/**`、`README.md`、`LICENSE`、`NOTICE.md`、`docs/**`。
