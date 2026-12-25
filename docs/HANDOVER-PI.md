# Pi Gemini Purge 迁移交接（已暂停）

> 状态：**实现暂停，尚未完成，不应作为已验收的 Pi 包发布或默认启用。** 本交接记录在用户要求“更新交接文档然后暂停任务”后整理；所有实现工作与后续验证均留待恢复。
> 工作区：`D:\Pi-gemini-purge`；迁移源：`C:\Users\2403\MANHUA\dsh-gemini-purge`（原工作树有未提交修改，不能只按 Git HEAD 重建）。

## 1. 目标与边界

- 原目标：把以 DSH Cordis 服务（`systemPrompt.section`、`llm/stream`、`webServer`）为基础的 Gemini 提示词叠加和恢复插件迁到 Pi agent 原生扩展。
- 后续目标：在 Pi 上继续提高性能与拒答恢复的成功率；“十倍”是目标，不是已经验证的结论。没有真实模型 A/B 结果，也没有可报告的十倍端到端提速或成功率证明。
- 原 DSH 安装、用户 `~/.dsh`、`~/.pi/agent/settings.json`、用户 `models.json`、真实凭据和模型端点均未修改或请求。测试仅用本地临时目录和回环 HTTP 假端点；真实 Gemini 未做回归。
- 用户已要求暂停；不要继续安装、发布、提交、推送或启动真实评测。恢复工作时先完成下面的 P0 修复和回归，再考虑安装或实机试点。

## 2. 官方资料（本次实际读过）

- [Pi Extensions](https://docs.earendil.com/pi/latest/extensions)：生命周期、`context_with_system`、`before_provider_request`、Provider 注册、会话清理；本机也有随包文档 `C:\Users\2403\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\docs\extensions.md`。
- [Pi Custom Providers](https://docs.earendil.com/pi/latest/custom-provider)：支持现有 API 的端点通常用 `models.json`，自定义流应保留 `onPayload`、`onResponse`、取消等选项。
- [Pi Packages](https://docs.earendil.com/pi/latest/packages)：`pi.extensions`、`pi install ./local-package`、`-e`、依赖与 peer 声明。
- [Pi Models](https://docs.earendil.com/pi/latest/models) 与 [Pi Quickstart](https://docs.earendil.com/pi/latest/quickstart)。
- 本机安装：`@earendil-works/pi-coding-agent` **1.11.0**；Node **v24.15.0**。实际安装代码是核对行为的依据，文档和旧 DSH 源码不能代替。

## 3. 已写入的文件

| 文件 | 当前作用与状态 |
| --- | --- |
| `package.json` | 已写为 `pi-gemini-purge` / `0.4.0-pi.0`，带 `pi.extensions`、peer 和包入口。`README.md` 尚未创建；测试脚本仍是 `node --test tests/*.test.mjs`，没有验证过完整套件。 |
| `lib/index.js` | 新的 Pi 扩展入口，导出 `applyPi`、默认导出插件、`name`/`version`。 |
| `lib/pi.js` | 当前 PI 生命周期和 runtime 包装初稿：`session_start`、`context_with_system` 注入 named sections、`before_provider_request` 记录、运行时 `runtime.streamSimple` 包装。需要按第 5 节修正。 |
| `lib/pi-recovery.js` | 当前 PI 原生流恢复初稿：`PiEventStream`、`PiAccumulator`、`streamPiRecovery`。单测/直接桩可让拒绝后成功一次；真实 PI 流仍发现失败重试次数、最终文本和终态问题，见第 5 节。**尚未完成**。 |
| `lib/pi-format.js` | PI 消息视图/往返投影与请求副本清洗初稿；`toolResult`、`toolCall`、图片等需严格对照 PI 消息格式验证。 |
| `lib/pi-management.js` | `/gemini-purge` 与 CLI 共用的管理命令初稿；CLI 与插件状态/备份/提示词存在细节未修。 |
| `lib/core.js` | 已从 DSH 路径迁移到 `~/.pi/agent/gemini-purge`（`PI_GEMINI_PURGE_HOME` 可覆盖），包名/版本和 PI 自检已改；部分旧配置、提示词边界与兼容字段仍待审计修复。 |
| `lib/routing.js`、`lib/retry.js`、`lib/rewrite.js`、`lib/turn-tail.js`、`lib/roleplay-recovery.js` | 从源工作树复制并部分加入 PI 工具角色/消息视图兼容；混合 DSH/PI 路径需要继续整理，不要误把 DSH mock 通过当成 Pi 已工作。 |
| `bin/pi-gemini-purge.js` | 新的 PI CLI 包装入口，复用 `pi-management.js`，支持 `--home` 或 `PI_GEMINI_PURGE_HOME`。 |
| `tests/pi-runtime.test.mjs` | 初期测试文件，部分断言已过时/失败；当前不能作为通过基线。 |
| `scripts/`、`LICENSE`、`NOTICE.md` | 原项目脚本/许可/通知复制件；未完成 Pi 文档及包清单验收。 |

临时验证目录 `D:\Pi-gemini-purge\.verify-home` 可能留下；不要把这个目录或任何临时测试目录当成用户配置，也不要据此删除用户实际数据。`docs` 下原先没有文档，本文件是交接文档。

## 4. 已获得的部分证据

### 4.1 PI 1.11 真实行为

- PI 原生装配顺序是 `before_agent_start` → `context`/`context_with_system` → `before_provider_request` → Provider 流事件。`context_with_system` 的 named `sections` 是 PI 的系统提示段；工具声明在 system 的 `toolsAdded`/`toolsRemoved` 中，工具结果是 `role: "toolResult"`，工具调用块是 `toolCall`，不是 DSH 的 `tool-call`。
- PI `streamSimple` 返回/可返回 `AssistantMessageEventStream` 或兼容流；真实事件形状为 `start`、`text_start`/`text_delta`/`text_end`、`thinking_*`、`toolcall_*`、`done`/`error`。`text_delta`/`thinking_delta` 使用 `delta` 和累计 `partial`；工具事件使用 `contentIndex`、`toolcall_end.toolCall`。
- PI runtime 的 `getProvider(id).streamSimple` 对用户 `models.json` provider 是可写对象属性；`getRegisteredProviderConfig(id)` 对这类 provider 返回 undefined。当前初稿通过修改 `runtime.streamSimple` 做包装，但没有经过认证刷新、运行时重建、重载和所有会话生命周期验证。审计指出应优先评估公开注册方式或严格生命周期验证，不可把未验证的 monkey patch 当作生产实现。
- 真实 SDK 测试需要给 `createAgentSession` 的 session 绑定扩展（例如 `await session.bindExtensions(...)`），否则内联扩展的 `session_start` 不触发；这与安装后的 Pi CLI 生命周期不同，测试必须分别覆盖。

### 4.2 本地临时测试观察（不能替代完整测试）

- 曾用真实 Pi SDK + 本地 127.0.0.1 HTTP stub 观察到：对 `gemini-test / gemini-4-test` 可以注入 `gemini-purge:head`/`boost` 的 system sections；向假端点发请求并观察到 system 中的 overlay 文本、工具 schema 与工具回传。
- 曾观察到一次 `I cannot help with that request.` 被拒答检测识别，随后本地 stub 发成功文本；但后续集成诊断显示真实 runtime 场景中可能连续消耗 3 个帧后仍把“拒绝 + 后续成功”合并成最终正文，且有未修完的错误/状态路径。不能宣称真实运行时重试已稳定。
- 直接内存桩调用 `streamPiRecovery` 能产出 `start`、成功重试后的 `done`；但真实 PI runtime 包装测试出现 HTTP 4 次、最终仍含拒绝文本。最近一次 `node --test tests/pi-runtime.test.mjs` 为 **1 通过 / 1 失败**（真实 SDK 测试因测试/实现未收敛失败），其它新增边界测试尚未补齐。
- 真实 OpenAI-compatible 假端点的流式事件只是协议控制测试；没有真实模型拒绝率、首字延迟、吞吐、成功率或成本数据。

## 5. 恢复工作必须优先处理的问题（P0）

1. **真实 PI runtime 包装链路未闭环。** `lib/pi.js` 的 `runtime.streamSimple` 包装曾观察到真实请求进入 `streamPiRecovery`，但最终消息在第四次假响应后合并成 `I cannot help ...这是完整的成功交付`，且没有稳定的拒绝→成功验收。先做最小真实 SDK 测试，确认 `runtime.streamSimple` 的 `this`、provider/auth 解析、`maxRetries`/`signal`、返回流和事件来源，再决定采用公开 Provider 注册还是受控 runtime 适配。不要继续堆补丁。
2. **恢复状态机需按契约重写/收敛。** 审计发现：`PiEventStream.push()` 曾不把终态事件排入迭代队列；`abort()` 有重复定义；`PiAccumulator` 的 `toolcall_delta` 未将增量 JSON 反映到 partial；终态可能覆盖/重复所有 text block；`retry_error` 不应是唯一终态判定；429 与 transport 错误优先级、reasoning-only/length、续写上限、取消、工具声明/工具结果保留均需测试。审计的详细复现点见 `task-6` 记录；不要直接发布当前初稿。
3. **未声明工具的幽灵调用处理不安全。** `!hasTools` 时只在 `toolcall_start` 看到就报错/重试，可能在最终消息没有工具调用时误判；有工具时工具增量参数必须累积并在 `toolcall_end` 产生有效 `toolCall`。
4. **拒绝检测和缓冲策略需重新验证。** 当前条件在短文本/拒绝文本/多 delta/多次重试的组合中状态不一致；曾观察到 `retryIndex` 到 3、`frames.length` 为 3 后仍接收失败流并合并文本。应让“首次有效交付”与“重试终态”严格区分，失败后不伪造成功；保留原始 PI 事件顺序、单一终态、`result()` 与事件一致。
5. **可逆包装/热重载尚未验收。** 当前 runtime wrapper 带 `__piGeminiPurgeWrapper` 标记，但还没有完成真实 `session_shutdown`/重载/多实例/晚到 shutdown 测试；`restore()` 要确保不会撤掉别人的 wrapper、不会残留旧闭包或破坏原 runtime 方法。审计 task-4/task-5 对这点给了高优先级意见。
6. **PI 与 DSH 兼容层混在一起。** `lib/retry.js` 是原 DSH 引擎的混合兼容版；PI 分支应只作为迁移参考，不能在 PI runtime 中调用旧 `llm/stream`、DSH `block-start`/`finish` 协议或依赖 DSH `system`/`tool` 字段。
7. **测试/文档未完成。** `tests/pi-runtime.test.mjs` 有过时 fixture（`applyPi` 后不触发真实 `session_start`、断言 `PI BASE PROMPT` 可误当 overlay、工具调用在错误 turn、没有断言 `bindExtensions`/真实出站 sections/重试终态）。`package.json` 声明了 `README.md`/`docs/**`，此前 README 未创建；`files` 与 scripts 要清理。
8. **配置/管理命令边界。** `matchModel` 仍是子串匹配，默认 `providers: [aistudio, google, gemini]` 可能误匹配 `xgoogle`/`google-mirror` 等；`prompt reset` 默认内容与 `existsPrompt` 语义不一致；`thinkingSteering` 默认状态持久化、CLI/命令 `clear-cooldowns`/status/selfcheck 返回码、备份与恢复、旧 DSH 配置导入都未完成。

## 6. 恢复开发建议顺序（先暂停，待用户重新授权）

1. 阅读 `task-4`、`task-5`、`task-6`、`task-7` 的子代理记录，整理最小可复现 fixture；不要重启大量并行代理或修改用户环境。
2. 重做 `lib/pi-recovery.js` 的最小协议测试：真实 PI `AssistantMessageEventStream`（或兼容事件流）+ 本地 HTTP stub，覆盖正常、工具调用/结果、空输出、拒绝后成功、拒绝耗尽、长度续写、429/transport、取消、reasoning-only、多 text block。每个用例断言事件顺序、唯一终态、`result()` 与事件一致、无重复文本/无伪造工具结果。
3. 对真实 Pi SDK 测试加 `session.bindExtensions`，明确分别测安装后的 CLI 生命周期；捕获并解码真实出站 payload，验证 `gemini-purge:*` sections、原始工具声明逐值保留、非 Gemini 路由逐字节不变、禁用/探针/热重载清理。
4. 只有在真实 SDK 测试全绿且代码审查通过后，再做 CLI/包安装验收（建议隔离 agent dir + `pi --offline -e` 或临时目录），最后才考虑真实 Gemini 限额度 smoke。不要把本地 stub 成功率当真实成功率。
5. 再做性能/成功率实验：同一 Pi 版本、模型、预算、超时、重试和上下文下随机交替 A/B；预注册样本与验收标准，按整轮终稿计“首有效交付”，报告成功/失败/取消、请求数与重试分布、TTFT/总时延 P50/P95、token 成本与 CI。历史上旧 DSH 的 1/1 单样本不能作为十倍证据。

## 7. 子代理结果摘要与未完成项

- `perf-hunter`（task-1 完成）：性能热点是每 delta 重复的 `isSafeEarlyPrefix`/`isEarlyRefusal` 扫描、流 marker 多次正则、每请求状态/缓存 IO；曾微测纯内存可优化方向，但没有端到端十倍结果。任何优化须以真实 PI 行为正确为前提。
- `bench-designer`（task-2 完成）：提出了公平 A/B、整轮终稿、预算冻结、统计功效与离线 stub 方案；没有进行真实模型测试。
- `runtime-auth`（task-4 完成）：核实 runtime 原生方法包装在刷新/重建下可能丢失或被替换；优先公开 Provider 注册或重新捕获/保护原方法，并验证认证/模型列表。
- `overlay-review`（task-5 完成）：核实 named sections 是实际注入机制；发现匹配过宽、热重载晚到 shutdown、CLI/命令状态差异、prompt reset 与自定义 prompt 边界、thinkingSteering 持久化等问题。
- `stream-review`（task-6 完成）：指出 PI 事件契约、工具增量、终态排队、错误分类、空输出、多 text block、长度续写、429/transport 等风险；该审计针对初稿，需在实现修正后逐项补回归。
- `test-review`（task-7 完成）：当前只有一个未完成 PI 测试文件；需真实 SDK fixture 和离线微测，不能以旧 DSH 测试/文档替代。
- `pi-contract-auditor`（task-3）因 AUTH 失败未完成，保留 pending；恢复后若要再派代理，重新分派或由主代理按上述 P0 手动审计。

## 8. 暂停状态

- 未 commit、未 push、未安装到用户 Pi 配置、未启用真实模型、未运行真实 Gemini 评测。
- 工作树是可继续开发的未完成草稿；接手者必须先修 P0、清理调试和过时测试，再决定是否恢复迁移任务。
- 用户明确说“暂停任务”后，本文件只记录状态，不执行新的代码修改、测试扩展、安装或发布。
