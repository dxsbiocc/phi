# 评测运行时与 UI 状态一致性根治方案（五项问题全量台账与验收标准）

- **创建日期**：2026-12-12
- **基线分支与提交**：`chore/release-v0.2.17`（`HEAD: 3f5be8d4`），对比问题采集版本 `v0.2.16`（`9a8dff13`）
- **实施分支**：`fix/runtime-and-ui-consistency`
- **文档状态**：代码、专项单测/主进程集成测试、静态门禁及打包版 `Phi.app` 本地 + 远端 SSH（`GPU`）真机 UI 端到端验收已完成（2026-12-13）
- **核心原则**：**未完成全部子项与验收门禁前，严禁将任何模块标记为“已解决”。表层下游修补（如仅做卡片去重、仅做空闲态止转）不得等同于根因闭环。**

---

## 0. 全局进度台账与防漏审契约（Anti-Fake-Completion Ledger）

每一项问题必须同时满足 **① 代码落地、② 单元/集成测试新增并通过、③ 静态架构门禁 0 报错、④ 真实交互/远端场景复现验证** 四项条件，方可由 `[ ]` 改为 `[x]`。

| 编号 | 问题名称 | 当前实施状态（`fix/runtime-and-ui-consistency`） | 已完成代码与测试证据 | 根因子项清单 | 验收状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P1** | **终止后再开启 Todo 仍在转圈** | 代码、单测（35/35）及真机 UI 已完成 | `todoTypes.ts`、`todoPanel.ts`、`TodoStepPanel.tsx`、`ChatView.tsx`、`ChatMessageList.tsx`、`chatTranscriptProjection.ts`、`todo-compat.ts`、`tests/todo-panel.test.ts` | `- [x]` P1.1 跨中断恢复新轮次未调 `todo` 前的旧快照惰性挂起（`'paused'`）<br>`- [x]` P1.2 人工审批/提问阻塞期间（`'awaiting_user'`）止转<br>`- [x]` P1.3 混合 `op+todos`、`items` 兼容映射与常见 `op` 同义词容错归一化 | `[x] 真机 UI 验收通过` |
| **P2** | **远端 Skill 导入报错（`omics-visualization`）** | 代码、单测（34/34）及真机 SSH `GPU` 已完成 | `app-kernel-session-launchers.ts`、`input-exec.ts`、`types.ts`、`workspace.ts`、`skill-bundle.ts`、`skill-bundle-transport.ts`、`skill-service.ts`、`remote-kernel-skills.ts`、`remoteSkillSyncNotice.ts`、`chatTimelineNotices.ts`、`tests/remote-skill-bundle-security.test.ts`、`tests/remote-runtime-dispatch-control.test.ts`、`tests/kernel-reconnect-fast-path.test.ts`、`tests/chat-notice-row.test.ts` | `- [x]` P2.1 单远端会话共享 `RemoteSshSession` 租约与单次批量 CAS 校验（5 Skill 命中仅 1 次建连 + 1 次校验命令）<br>`- [x]` P2.2 插件级 `allowedRoot`（`plugin.dir`）与包内合法相对软链安全解引用（仍拒绝越界/悬空/循环软链）<br>`- [x]` P2.3 远端 CAS 目录锁串行化 + `.trash-*` 原子交换（杜绝并发 `mv` 目录嵌套与原地 `rm -rf` 竞态）<br>`- [x]` P2.4 `RemoteSkillSyncNotice` 透传脱敏失败原因 `failureDetails` 并在时间线卡片展示（损坏软链异常横幅由单测覆盖，真机 `GPU` 实测 5 Skill 含 `omics-visualization`/`create-template`/`rnaseq-workflow` 零误报加载） | `[x] 真机 SSH 验收通过` |
| **P3** | **双审查 Subagent 仅显示 1 个后台任务** | 代码、单测（31/31）及真机 UI 已完成 | `backgroundJobs.ts`、`session-routing-engine.ts`、`tests/background-jobs.test.ts`、`tests/session-routing-resilience.test.ts` | `- [x]` P3.1 `selectBackgroundJobs` 纳入活跃态前台子智能体，对齐顶部 Tab / Dock / Jobs 计数<br>`- [x]` P3.2 `SessionRoutingEngine` 实时事件 + `list()` 联动维护 `lastKnownActiveAgentRuns`，重连窗口保活并在退役/`dispose` 清空 | `[x] 真机 UI 验收通过` |
| **P4** | **Subagent `<phi_agent_result>` 未用 JSON 组件渲染** | 代码、单测（23/23）及真机 UI 已完成 | `structuredJson.ts`、`StructuredJsonView.tsx`、`ChatAssistantMessage.tsx`、`agentExecutionTypes.ts`、`agentExecutionRestore.ts`、`agentExecutionEvents.ts`、`subagentTabs.ts`、`subagentSession.ts`、`tests/structured-json.test.ts`、`tests/subagent-session-view.test.ts`、`tests/agent-report-text.test.ts` | `- [x]` P4.1 `structuredJson.ts` 原生解包 `<phi_agent_result>`（含同行前置/尾随正文）交由 `StructuredJsonView`（`label: 'JSON · Agent Result'`）渲染<br>`- [x]` P4.2 流式未闭合标签防闪烁隐藏，且实时转录与 `rawFinalReport` 回退路径渲染一致（主会话摘要仍保持剥离） | `[x] 真机 UI 验收通过` |
| **P5** | **交付文件问题未彻底解决（漏出卡片）** | 代码、单测（34/34 + 主进程集成 314/314）及本地 + SSH `GPU` 真机 UI 已完成 | `remote-present-tool.ts`、`tool-registry.ts`、`final-declaration.ts`、`run-artifact-ledger.ts`、`session-event-persistence.ts`、`prompt-run-execution.ts`、`prompt-run-start.ts`、`deliverables-presentation.ts`、`desktop-deliverables.ts`、`phi-main-system-prompt.ts`、`tests/final-deliverable-declaration.test.ts`、`tests/present-files.test.ts`、`tests/remote-present-files.test.ts` | `- [x]` P5.1 SSH 会话接线 `buildPresentFilesToolForHost` → `buildRemotePresentFilesTool`<br>`- [x]` P5.2 放宽 `parseFinalDeliverablePaths` 单换行、尾随 `<phi_next_action>` 及文本下一步建议容错<br>`- [x]` P5.3 Run 级产物账本 `run-artifact-ledger.ts` 全工具覆盖、代码块剥离、文档顺序保持与列表 `description` 提取直通 `files_presented`，并修复 `cursor-agent` 单消息内联 `toolCall`、尾随 `toolResult` `message_start` 清空及延迟账本重算三项真机问题<br>`- [x]` P5.4 子目录唯一忽略大小写文件名消歧、隔离目录过滤与主系统提示词工作区落盘约束 | `[x] 真机本地 + SSH 验收通过` |

---

## 1. 模块一（P1）：Todo 跨轮次生命周期归属与人工阻塞态收敛

### 1.1 现存代码根因
1. **跨中断越界复活旧快照**：
   - `src/renderer/src/lib/todoPanel.ts:302` 的 `latestTodoSnapshot(items)` 无边界倒序扫描整段历史，不区分快照是否位于 `run_interrupted` / `run_failed` / `run_completed` 之前。
   - `src/renderer/src/lib/todoPanel.ts:321` 的 `resolveTodoRunState(items, isGenerating)` 首行写死 `if (isGenerating) return 'running'`。一旦中断后点击 `继续` 或发送新消息（`isGenerating === true`），即使新 Run 尚未调用 `todo`，旧 Run 遗留的 `2/10 · in_progress` 立即被强行恢复旋转。
2. **人工审批/交互挂起期误判为执行中**：
   - 当弹出终端命令审批（如 `Accessing path outside project: /tmp`）或 `ask_user_question` 等待用户响应时，主进程处于 `needs_approval` / `needs_input` 挂起态，无任何代码在执行；但前端 `ChatMessageList.tsx:199` 仅传 `activeRun: isGenerating`（仍为 `true`），导致胶囊与任务行持续空转。
3. **旧中断横幅按钮残留与混合参数容错不足**：
   - 下方已启动新 Run 时，历史时间线中的 `run_interrupted` 卡片仍显示可点击的 `继续` 按钮；
   - `src/main/agent/engine/phi-extension/extensions/todo-compat.ts:154,326` 仅当 `input.op === undefined && Array.isArray(input.todos)` 时介入，若第三方模型（如 DeepSeek V4.1 Flash）混传 `{ op: "update", todos: [...] }` 或使用 `op: "complete" | "done"` 同义词导致 OMP 原生 `TodoTool` 报错，快照即停留在旧状态。

### 1.2 第一性原理不变量与详细方案
- **核心不变量**：
  $$\text{Spin} \iff \text{isGenerating} \land \neg\text{isAwaitingUser} \land \text{snapshotTouchedInActiveSegment}$$

1. **扩展 `TodoRunState` 与快照归属解析**（`src/renderer/src/lib/todoTypes.ts`、`src/renderer/src/lib/todoPanel.ts`）：
   - 将 `TodoRunState` 扩展为：
     ```ts
     export type TodoRunState =
       | 'running'
       | 'awaiting_user'
       | 'paused'
       | 'completed'
       | 'failed'
       | 'interrupted'
     ```
   - 新增 `resolveLatestTodoContext(items)`，在倒序查找最近一次成功 `todo` 快照的同时，记录该快照之后是否出现过终态生命周期项（`run_interrupted` / `run_failed` / `run_completed`），即 `isFromSettledRun: boolean`。
   - 升级 `resolveTodoRunState(items, { isGenerating, isAwaitingUser })`：
     - 若 `isGenerating && isAwaitingUser` → 返回 `'awaiting_user'`（Pill 与原 `in_progress` 行展示静态等待确认态，文案 `x/N · 等待确认` / `x/N · Awaiting confirmation`，`spin: false`）；
     - 若 `isGenerating && isFromSettledRun`（新 Run 刚启动、尚未产生属于本轮活跃段的 `todo` 调用）→ 返回 `'paused'`（展示静态图标与 `x/N · 待继续` / `x/N · Paused`，`spin: false`）；直到本轮首次调用 `todo` 后自动切入 `'running'`；
     - 非生成态下保持现有 `completed` / `failed` / `interrupted` 确定性派生。
2. **透传人工挂起信号与收起过期 `继续` 按钮**（`ChatView.tsx`、`ChatMessageList.tsx`、`chatTranscriptProjection.ts`）：
   - 将 `Boolean(pendingApproval || pendingUserInteraction)` 作为 `awaitingUser` 传入 `ProjectionOptions`（当 `awaitingUser` 变化时触发 `projectFullTranscript` 重新派生 `todoRunState`）。
   - 在渲染 `noticeKind === 'run_interrupted'` 警告卡片时，仅当该条目之后不存在任何更新的 `user` 消息或 `run` 生命周期项且 `!isGenerating` 时，才渲染 `继续` 按钮。
3. **增强 `todo-compat.ts` 宽容归一化**：
   - 只要 `Array.isArray(input.todos)` 非空（即使模型同时传了 `op: 'update' | 'write' | 'set' | 'init'`），统一走 `reconcileTodoPhases` + `{ op: 'view' }` 同步路径；
   - 对单任务 `op` 别名（如 `op: 'complete' | 'finish' | 'mark_done'` 映射到 OMP 标准 `'done'`，`items` 字符串数组兼容映射到 `todos`）做前置归一化。

### 1.3 验收标准（P1）
- **单元测试（`tests/todo-panel.test.ts`、`tests/todo-compat.test.ts`）**：
  1. 历史含 `todo(2/10, in_progress)` → `run_interrupted` → 新 `user` + `run_started`（尚无新 `todo`）且 `isGenerating: true` 时：`resolveTodoRunState` 返回 `'paused'`，`pillPresentation` 中 `spin === false`；一旦追加新 `todo(3/10, in_progress)`，立即切换为 `'running'` 且 `spin === true`。
  2. `isGenerating: true` 且 `awaitingUser: true` 时：`resolveTodoRunState` 返回 `'awaiting_user'`，Pill 与列表项 `spin === false`。
  3. 模型传入 `{ op: 'update', todos: [...] }` 或 `{ op: 'complete', ... }` 时：`todo-compat` 零报错完成状态迁移并返回最新 `details.phases`。
- **UI 验收**：
  - 复现应用中断恢复点击 `继续` 的前几秒：胶囊保持静态不转圈，且原 `Run interrupted` 横幅上的 `继续` 按钮立即消失；触发越界命令审批弹窗期间，胶囊立即停止旋转并显示等待确认状态。

---

## 2. 模块二（P2）：远端 Skill 传输通道复用、安全软链解引用与错误透传

### 2.1 现存代码根因
1. **每次 `execWithInput` 新建独立 `ssh -M` ControlMaster**：
   - `src/main/agent/remote-runtime/workspace.ts:44` 调用 `createRemoteRuntimeInputExec(binding.config.connect)`（`src/main/agent/remote-runtime/input-exec.ts:21–35`），每次执行单条校验或上传脚本都重新调用 `connectRemoteSshSession()` 建立并销毁整套 OpenSSH Master 进程。单会话同步 5 个 Skill 最多触发 12 次完整 SSH 握手，多 GPU 会话并发时极易触发 `sshd MaxStartups` 拒绝或 `15s` 超时。
2. **重型包 Base64 拼入单条 Shell Heredoc + 包内软链一刀切拒绝**：
   - `src/main/agent/remote-runtime/skill-bundle-transport.ts:242` 将整个 `tar.gz` 转为 Base64 内联进 Shell 脚本字符串一次性写入 `stdin.end(script)`；
   - `src/main/agent/remote-runtime/skill-bundle.ts:143` 对任何 `entry.isSymbolicLink()` 直接抛错，未区分“指向插件/Skill 包内部的合法相对软链”与“越界危险软链”。
3. **远端 CAS 目录非原子 `rm -rf` 与前端错误原因黑盒**：
   - `skill-bundle-transport.ts:318` 对 `$phi_target` 执行 `rm -rf` 后再 `mv`，多会话并发修复同一 hash 目录存在竞态；
   - `src/main/agent/remote-kernel-skills.ts:199–211` 吞掉 `errorMessage(error)`，`src/shared/remoteSkillSyncNotice.ts` 仅含 `failedSkillNames: string[]`，UI 无法得知具体失败原因。

### 2.2 第一性原理不变量与详细方案
- **核心不变量**：**单远端会话复用同一认证 SSH 多路复用连接；CAS 内容寻址目录一经校验落盘即不可变（Immutable）；控制面索引与重型脚本载荷按需解耦；任何同步失败必须在 UI 可诊断、可重试。**

1. **复用持久 `RemoteSshSession` 与 SFTP/流式二进制上传**（`workspace.ts`、`app-kernel-session-launchers.ts`、`skill-bundle-transport.ts`）：
   - 在 `openRemoteTarget` / `openRemoteRuntimeWorkspace` 中复用同一个已连接的 `RemoteSshSession`（或共享主机级连接租约），避免 `stageRemoteKernelSkills` 循环中反复新建/销毁 `ssh -M` Master；
   - 校验可合并为单次批量远端探测（一次 SSH stdio 调用检查所有候选 bundle hash 的 `.phi-skill-bundle` 标记，已就绪的 hash 实现 $O(1)$ 秒级跳过）；需要上传的新归档通过 `session.uploadFile`（SFTP / Helper 二进制通道）传输至远端临时文件后解包，不再构造多 MB 的 Base64 Shell 字符串。
2. **包内安全软链解引用**（`src/main/agent/remote-runtime/skill-bundle.ts`）：
   - 扫描目录遇到 `entry.isSymbolicLink()` 时，解析 `targetRealPath = realpathSync(entryPath)` 与包安全根 `allowedRootRealPath`（若属于插件则为 `plugin.dir` 的 `realpath`，否则为 `skillDir` 的 `realpath`）：
     - 若 `targetRealPath` 严格位于 `allowedRootRealPath` 内部且无环路，将其解引用作为普通文件/目录打入 tar 包（远端落盘全为普通文件，天然满足远端零软链安全不变量）；
     - 仅当指向包外或悬空软链时才抛出明确路径错误。
3. **远端 CAS 幂等原子发布与渐进式同步**：
   - 发布阶段采用原子目录交换：若远端 `$phi_target/.phi-skill-bundle` 已存在且 hash 匹配，直接清理 `$phi_stage` 正常返回；若需修复损坏目录，先将旧 `$phi_target` `mv` 为带随机后缀的 `.trash-*` 再原子 `mv "$phi_stage" "$phi_target"`，最后后台清理 `.trash-*`，杜绝并发 `rm -rf` 破坏正在读取的文件。
   - （可选进阶/分步落地）对无 `scriptTools` 声明或未激活的 Skill，启动仅同步 `SKILL.md`，首次执行 `skill_run` / `read("skill://...")` 时按需触发完整 bundle 上传。
4. **结构化错误透传与重试**（`src/shared/remoteSkillSyncNotice.ts`、`chatTimelineNotices.ts`）：
   - 在 `RemoteSkillSyncNotice` 中新增可选 `failureDetails?: ReadonlyArray<{ name: string; reason: string }>`（脱敏本机绝对路径前缀后保留明确原因，如大小超限、越界软链、SSH 超时、远端磁盘满等），在聊天警告卡片中展示具体原因。

### 2.3 验收标准（P2）
- **单元测试（`tests/remote-skill-bundle-security.test.ts`、`tests/remote-kernel-skills.test.ts`）**：
  1. Skill 目录内含指向同一插件目录内共享模块（如 `../../shared/phikit.py`）的软链 → 成功解引用打包并通过远端零软链校验；指向插件目录外的软链（如 `/etc/passwd` 或 `../../../outside`） → 精确拒绝并在 `syncNotice.failureDetails` 中给出原因。
  2. 同步 5 个已启用 Skill 时：`connectRemoteSshSession` 建连次数为 **1**（复用已有会话连接），且批量缓存命中时仅执行 **1 次** 远端校验命令。
  3. 两个并发上传同一 hash 的协程竞争时，零报错、零目录嵌套污染。
- **真实远端验收**：
  - 启用 `create-template`、`omics-visualization`、`rnaseq-workflow` 同时打开/切换多个 GPU 项目会话，零 `Some remote Skills were not synced` 误报；人为构造异常 Skill 时，UI 横幅明确显示具体失败原因。

---

## 3. 模块三（P3）：并发子智能体全局任务视图一致性与远端保活

### 3.1 现存代码根因
1. **前台同步子智能体被 `Background Jobs` 硬过滤剔除**：
   - `src/main/agent/agents/tool.ts:272` 中 `const background = record.background === true` 默认将未显式传 `background: true` 的子智能体（如直接调用 `ScientificAudit({ task })`）记为 `background: false`。
   - 顶部工作区标签页（`SubagentSessionView`）与底部 `ChatStatusDock`（`runningAgentRuns`）均无差别展示所有运行中的子智能体，唯独 `src/renderer/src/features/jobs/lib/backgroundJobs.ts:217` 写死 `.filter((run) => run.background)`，导致同时运行两个 `ScientificAudit`（例如一前一后、或跨会话不同调用方式）时，`Background Jobs` 面板与角标只显示 `Running 1`。
2. **远端会话瞬时非 `isLive` 期间丢失活跃列表**：
   - `src/main/agent/engine/session-routing-engine.ts:624–632` 在 `!owner.driver?.isLive` 时直接返回 `[]`，短暂重连窗口内后台会话的活跃子智能体会从面板中闪烁消失。

### 3.2 第一性原理不变量与详细方案
- **核心不变量**：**全局活跃子智能体集合在“顶部打开的子会话标签页”、“会话底部状态胶囊”和“右上角后台任务面板”三个视图中必须同源等价；父轮次是否 `await` 只影响调度标签，不影响子任务在运行期的可见性。**

1. **对齐 `selectBackgroundJobs` 活跃子智能体过滤规则**（`src/renderer/src/features/jobs/lib/backgroundJobs.ts`、`backgroundJobLabels.ts`）：
   - 将第 217 行过滤条件改为：
     - **活跃态（`run.canControl !== false && (run.state === 'queued' || run.state === 'running')`）**：不论 `run.background` 为 `true` 或 `false`，**一律纳入 `active` 列表**（操作描述可按 `run.background` 精细区分 `派发子智能体` / `同步审查子智能体`，均支持点击跳转对应临时会话标签页或中止）；
     - **已完结态（`recent` 历史列表）**：为避免短平快的前台工具型子调用刷屏历史记录，完结后仅保留 `run.background === true`（或耗时超过阈值/用户曾打开过的任务）进入 `recent`。
2. **远端重连窗口活跃快照缓存**（`src/main/agent/engine/session-routing-engine.ts`）：
   - 在 `Owner` 上维护 `lastKnownActiveAgentRuns` 缓存（由 `agentRun.started` / `agentRun.step` / `agentRun.finished` 事件及上次成功 `list()` 同步更新，会话显式 `dispose` 或退役时清空）；当 `owner` 未退役但 `driver` 处于短暂重连中时，回退返回最近已知未完结项，杜绝多 GPU 会话并发时角标跳变。

### 3.3 验收标准（P3）
- **单元测试（`tests/background-jobs.test.ts`、`tests/session-routing-engine.test.ts`）**：
  1. 同时传入 1 个 `background: true`（`state: 'running'`）和 1 个 `background: false`（`state: 'running'`）的 `ScientificAudit` 任务时：`selectBackgroundJobs(...).active` 长度必须为 **2**，`useActiveBackgroundJobCount` 角标计数为 **2**。
  2. 同一会话内并行派发 2 个同名 `ScientificAudit`（不同 `agentRunId`）时，`key`（`agent:${agentSessionId}:${agentRunId}`）互不冲突，面板完整渲染 2 张独立卡片，点击分别定位到各自的临时会话 Tab。
  3. 远端 `Owner` 处于重连瞬态（`!retired && !driver?.isLive`）时，`agentRuns.list({})` 仍能返回未结算的活跃子任务快照。
- **UI 验收**：
  - 同时运行两个 `ScientificAudit`（含单会话并发及双 GPU 项目并发两种场景），顶部标签栏、输入框上方状态胶囊与右上角 `Background Jobs` 的运行数量完全一致。

---

## 4. 模块四（P4）：Subagent `<phi_agent_result>` 协议信封解包与 JSON 组件渲染

### 4.1 现存代码根因
1. **协议格式与 JSON 分段扫描器词法规则冲突**：
   - `resources/agents/ScientificAudit.md:50`、`step-prompt.ts:239`、`research-evidence.ts:35` 强制要求子智能体输出以裸 `<phi_agent_result>{...}</phi_agent_result>` 开头且**禁止包裹在代码围栏内**。
   - `SubagentSessionView.tsx:56` 在实时/持久化转录模式（`transcript.hasTranscript === true`）下原样将消息交给 `ChatAssistantMessage.tsx`，而 `src/renderer/src/lib/structuredJson.ts:193,219` 的 `splitStructuredJsonSegments` 只识别 ```` ```json ```` 代码块或行首直接以 `{`/`[` 开头且行尾无多余字符的裸 JSON，导致 `<phi_agent_result>{...}</phi_agent_result>` 被当作普通 Markdown 文本原样吐出。
2. **实时转录与回退消息两条路径不一致**：
   - `subagentTabs.ts:61` / `agentExecutionEvents.ts:8` 用 `stripAgentReportMetadata` 直接删掉了 `<phi_agent_result>`，而 `SubagentTranscriptStore` 原样保留，造成有无持久化转录文件时用户看到的内容不一致。

### 4.2 第一性原理不变量与详细方案
- **核心不变量**：**机器协议定界符 `<phi_agent_result>` 绝不能作为原始文本出现在任何人类可读的 UI 表面；其内部结构化载荷在子智能体详情会话中统一解包为 `StructuredJsonView` 组件渲染，在主会话汇报摘要中保持剥离。**

1. **在 `structuredJson.ts` 中原生支持 `<phi_agent_result>` 信封解包与流式防闪烁**：
   - 在 `splitStructuredJsonSegments(text)` 中新增对 `<phi_agent_result>[\s\S]*?<\/phi_agent_result>` 的精确子串扫描（支持标签前后同一行紧邻正文或换行分隔）：
     - 提取标签内部文本，若 `parseStructuredJson(inner)` 解析为合法 JSON 容器，生成 `{ kind: 'json', value: parsed, raw: inner.trim(), title?: 'Agent Result' }` 段，剥离外层 `<phi_agent_result>` / `</phi_agent_result>` 标签；
     - 若标签内部 JSON 损坏无法解析，剥离外层 XML 标签符号后安全降级展示，绝不裸露 `<phi_agent_result>` 标签；
     - **流式未闭合保护**：若消息中存在未闭合的 `<phi_agent_result>`（流式生成前半段 JSON 期间），将该未闭合区间暂从可见 Markdown 段中缓冲隐藏（或折叠为轻量生成态提示），待 `</phi_agent_result>` 到达闭合后原子渲染为 `StructuredJsonView`。
2. **增强 `StructuredJsonView` 可选标题与默认折叠体验**（`src/renderer/src/components/chat/StructuredJsonView.tsx`）：
   - 支持可选 `label?: string` 属性（默认 `'JSON'`，对于 `<phi_agent_result>` 可显示 `'JSON · Agent Result'`），保持现有的 Tree / Raw 切换、一键展开/折叠与复制能力。
3. **统一 `SubagentSessionView` 回退路径**（`src/renderer/src/features/chat/lib/subagentSession.ts`、`subagentTabs.ts`）：
   - 主会话时间线中的折叠摘要与传给主 Agent 的文本继续剥离协议头；在 `SubagentSessionView` 详情视图中，实时转录与回退报告统一走同一套 `<phi_agent_result>` → `StructuredJsonView` + 正文 Markdown 分段渲染。

### 4.3 验收标准（P4）
- **单元测试（`tests/structured-json.test.ts`、`tests/subagent-session-view.test.ts`）**：
  1. 输入 `<phi_agent_result>{"status":"completed","missingInputs":[],"research":{"subquestion":"...","answer":"..."}}</phi_agent_result>\n\nExisting audit outputs used...` 时：`splitStructuredJsonSegments` 返回 `[ { kind: 'json', value: { status: 'completed', ... } }, { kind: 'markdown', text: 'Existing audit outputs used...' } ]`，输出中**零残留** `<phi_agent_result>` 或 `</phi_agent_result>` 字符串。
  2. 标签与正文在同一行紧邻（`...</phi_agent_result>Existing...`）以及流式半闭合（`<phi_agent_result>{"status":"comp`）场景下，均不泄漏裸 `<phi_agent_result>` 文本。
- **UI 验收**：
  - 打开任意已完成或运行中的 `ScientificAudit` / `PlanStep` 临时会话标签页，顶部的结构化结果均以带 Tree/Raw 切换与键值高亮的 `StructuredJsonView` 卡片渲染，下方正文排版干净。

---

## 5. 模块五（P5）：交付文件确定性收口账本、远端工具接线与路径消歧

### 5.1 现存代码根因
1. **Direct / `todo` 模式下无运行时产物账本兜底**：
   - PR #41 仅修了已存在 `files_presented` 事件时的卡片去重；当模型在长任务结尾（如 `Grok 4.6 Fast` 运行 15 分钟后）仅在 Markdown 正文写出 `Deliverables: answer.txt, trace.md, audit_report.md` 而忘调 `present_files` 时，系统产生 **0 张** `PresentedFilesCard`。
2. **SSH 远端会话误挂本地版工具描述，`buildRemotePresentFilesTool` 闲置**：
   - `src/main/agent/deliverables/remote-present-tool.ts:9`（`buildRemotePresentFilesTool`）定义了却从未被引用；`src/main/agent/engine/in-process/tool-registry.ts:406` 在 `executionHost === 'ssh'` 时仍注册写着 `"Declare the most important existing local result files..."` 的 `buildPresentFilesTool`，误导模型在远端 GPU 项目上规避调用。
3. **`<!-- phi:deliverables [...] -->` 语法校验过于脆弱**：
   - `src/main/agent/deliverables/final-declaration.ts:35` 强求注释前必须有 `\n\n` 双换行且必须位于全文最末尾；单换行前导或后方跟着 `<phi_next_action>` 时直接静默返回 `[]`。
4. **子目录产物与隔离审计目录路径失配**：
   - 当审计报告实际生成于子目录（如 `results/scientific_audit/AUDIT_REPORT.md`）或 `$PHI_AUDIT_SCRATCH_DIR`，而主 Agent 在总结中简写为裸文件名 `audit_report.md` 时，严格按根目录精确匹配的校验器直接按 `missing` 拒绝。

### 5.2 第一性原理不变量与详细方案
- **核心不变量**：**凡是本轮运行实际在工作区内产出/更新（或由用户明确要求并在最终答复中作为交付物列出）、且经文件系统 `lstat + realpath` 验真存在的最终结果文件，无论模型是否记得调用 `present_files`，都必须在收口阶段确定性地生成 `PresentedFilesCard`；同时绝不将未被提及的中间临时文件误判为交付物。**

1. **接入 `buildRemotePresentFilesTool`**（`src/main/agent/engine/in-process/tool-registry.ts`）：
   - 在 `tool-registry.ts:406` 根据 `executionHost === 'ssh'` 分支选择 `buildRemotePresentFilesTool` 或 `buildPresentFilesTool`，彻底激活远端专用描述。
2. **增强 `parseFinalDeliverablePaths` 容错度**（`src/main/agent/deliverables/final-declaration.ts`）：
   - 解析前先剥离尾随空白与 `<phi_next_action>` 建议块（兼容两者任意先后顺序）；
   - 将前导空行硬限制 `!/\r?\n[ \t]*\r?\n$/` 放宽为独立成行（前导为行首或单换行 `\r?\n` 且处于代码围栏之外即可），消除静默丢弃。
3. **建立 Run 级确定性产物账本（Run-Scoped Artifact Ledger）与最终回复对齐自动收口**（`session-event-persistence.ts`、`final-declaration.ts`、`prompt-run-execution.ts`、`deliverables-presentation.ts`）：
   - **步骤 A（记录本轮写入账本 $W_{\text{run}}$）**：在 `SessionEventPersistenceRun` 中收集本轮成功执行的 `write`、`edit`、`multi_edit`、`notebook_*`、`skill_run` 工具目标路径（以及子智能体汇报中的 `evidence` / 产物路径，自动过滤 `$PHI_AUDIT_SCRATCH_DIR`、`.git/`、`__pycache__/`、`node_modules/` 等非交付路径）。
   - **步骤 B（提取最终回复中的显式交付引用 $M_{\text{reply}}$）**：当本轮正常结束（`stopReason === 'stop'`）且模型未通过 `present_files` 覆盖全部交付物时，除解析 `<!-- phi:deliverables [...] -->` 外，自动解析最终回复末尾显式交付段落（如 `Deliverables:` / `交付文件：` / `输出结果：` 列表项中的内联代码或路径 token，以及回复中引用且命中本轮写入账本 $W_{\text{run}}$ 的工作区相对路径，上限遵守 `MAX_DELIVERABLE_CANDIDATES = 16`）。
   - **步骤 C（子目录唯一后缀消歧与真实文件系统验真）**：
     - 若回复中写的是裸文件名（如 `audit_report.md`），在工作区根目录不存在，但在本轮产物账本 $W_{\text{run}}$（或子智能体汇报的 `evidence` 路径）中存在**唯一**精确文件名或忽略大小写匹配的工作区子路径（如 `results/scientific_audit/AUDIT_REPORT.md`），自动将其归一化为该真实工作区相对路径，并提取列表项中的破折号后说明作为 `description`；
     - 所有候选路径统一交由现有的 `validatePresentedFiles`（本地）或 `validateRemotePresentedFiles`（SSH 远端 Perl `realpath + O_NOFOLLOW` 安全校验）验真后，通过 `finalizePromptDeliverables` 发出 `files_presented` 事件（与本轮已通过 `present_files` 交付过的路径自动按规范化相对路径去重）。
4. **隔离审计报告受控落盘提示/晋升**：
   - 在主系统提示词与 `ScientificAudit` 衔接约定中明确：若用户指令要求在工作区交付独立的 `audit_report.md`，主 Agent 需基于 `ScientificAudit` 核验结论在工作区目标路径写出正式报告文件（而非引用会话结束后即销毁的 `$PHI_AUDIT_SCRATCH_DIR` 临时路径）。

### 5.3 验收标准（P5）
- **单元测试（`tests/final-declaration.test.ts`、`tests/deliverables-presentation.test.ts`、`tests/remote-present-files.test.ts`）**：
  1. `executionHost === 'ssh'` 创建会话工具表时：`present_files` 工具描述为 `PHI_REMOTE_PRESENT_FILES_DESCRIPTION`（不再出现 `"local result files"`）。
  2. `<!-- phi:deliverables ["answer.txt","trace.md"] -->` 前面仅有单换行 `\n`，或后面紧跟 `<phi_next_action>` 行时：`parseFinalDeliverablePaths` 均能 100% 提取路径。
  3. **第 4 页原样回归用例**：模拟一轮未调用 `present_files`、也未写 `<!-- phi:deliverables -->` 的 Direct+`todo` 运行，模型写出了 `answer.txt`、`trace.md` 且子智能体证据含 `results/scientific_audit/AUDIT_REPORT.md`，最终回复末尾包含：
     ```markdown
     Deliverables:
     - `answer.txt` — final answer to the resistance-mechanism question
     - `trace.md` — full analysis trace (objective through limitations)
     - `audit_report.md` — independent check of those statistics against the tables
     ```
     运行结束后，`finalizeDeliverables` 确定性生成包含 `answer.txt`、`trace.md`、`results/scientific_audit/AUDIT_REPORT.md`（附带各自描述文本）的单一 `files_presented` 事件，零重复、零漏项。
  4. **反误报安全用例**：模型在正文普通代码围栏中举例提到的不存在路径、越界路径（`../secret`、`/tmp/foo`）或本轮生成的数十个未在最终结论/交付段提及的中间缓存文件，**绝不**被误加入 `PresentedFilesCard`。
- **本地与 SSH 远端 UI 验收**：
  - 在本地项目与 GPU（SSH）项目上实测不调 `present_files` 仅输出 `Deliverables:` Markdown 列表的场景，底部均稳定渲染 `PresentedFilesCard`，且点击每张卡片均可直接预览打开对应远端/本地文件。

---

## 6. 统一静态门禁与交付核验命令（Sign-Off Checklist）

所有模块代码完成后，必须依次跑通以下命令且 **0 Error / 0 Warning / 0 Violation**，并在本节记录实测通过日期与 Commit Hash 后，才允许宣告全部解决：

```bash
# 1. Node / Main / Kernel 类型检查
npx tsc --noEmit -p tsconfig.node.json

# 2. Renderer 前端类型检查
npx tsc --noEmit -p tsconfig.web.json

# 3. Tests 类型检查
npx tsc --noEmit -p tsconfig.tests.json

# 4. 前后端架构边界检查
node scripts/check-frontend-boundaries.mjs

# 5. 变更文件 ESLint 门禁（含复杂度与文件行数上限）
npx eslint <changed_files>

# 6. 五大模块专项回归测试集（13 组套件）
node --import ./scripts/test-loader.mjs --test \
  tests/todo-panel.test.ts \
  tests/remote-skill-bundle-security.test.ts \
  tests/remote-runtime-dispatch-control.test.ts \
  tests/kernel-reconnect-fast-path.test.ts \
  tests/chat-notice-row.test.ts \
  tests/background-jobs.test.ts \
  tests/session-routing-resilience.test.ts \
  tests/structured-json.test.ts \
  tests/subagent-session-view.test.ts \
  tests/agent-report-text.test.ts \
  tests/final-deliverable-declaration.test.ts \
  tests/present-files.test.ts \
  tests/remote-present-files.test.ts
```

- `[x]` 静态门禁全绿核验通过（2026-12-13：`tsc --noEmit` 覆盖 `tsconfig.node.json` / `tsconfig.web.json` / `tsconfig.scripts.json`、`check-frontend-boundaries.mjs`、`check-main-boundaries.mjs`（`src/main/index.ts` 为 `3984/3985` 行）、`check-engine-boundary.mjs`、`check-resources.mjs`、`check-asar-unpack.mjs` 及 `eslint` 全部 **0 Error**）
- `[x]` 五大模块专项单测与主进程集成测试全绿核验通过（2026-12-13：13 组专项套件 + 新增 `cursor-agent` 交付物回归单测全部通过，`node scripts/test-main.mjs` 主进程集成测试 **314/314** 全部通过，0 失败）
- `[x]` 本地 + 远端 SSH/GPU（`dist/mac-arm64/Phi.app`）真实会话端到端 UI 验收通过（2026-12-13）：
  - **P1**：真机实测 `✴ 1/3 · In progress`（旋转）→ `Ask` 命令审批与越界 `/tmp` 审批期间 `① 1/3 · Awaiting confir...`（静止止转）→ 点击中止 `⏸ 1/3 · Interrupted`（静止）→ 新轮次未调 `todo` 前 22s+ 保持 `☑ 1/3 · Paused`（静止不空转），历史 `Run interrupted` 横幅上的过期 `Continue` 按钮自动隐藏。
  - **P2**：在打包版 `Phi.app` 安装启用 `Bulk RNA-seq v0.8.0` 与 `Visualization v1.4.0`（共 5 项启用 Skill：`create-template`、`create-wrapper`、`environment-setup`、`omics-visualization`、`rnaseq-workflow`），连接真实 `GPU`（SSH）服务器会话，零 `Some remote Skills were not synced` 误报，远端内核完整加载全部 5 项 Skill（损坏软链 `failureDetails` 脱敏横幅由单测验证）。
  - **P3**：单会话并发派发两个 `ScientificAudit`（`background: false` + `background: true`），底部 `ChatStatusDock`（`2 agents running`）、右上角 `Background Jobs` 角标（`2`）与面板列表（`Running 2` 双卡片）完全一致。
  - **P4**：点击 `Open agent session` 打开 `ScientificAudit` 详情页，顶部 `<phi_agent_result>` 原生渲染为 **`JSON · Agent Result 4 keys`**（`StructuredJsonView`，含 `Tree | Raw` 切换与复制按钮），零裸 XML 标签残留。
  - **P5**：真机定位并修复 `cursor-agent`（`Grok 4.6`）单消息交错 `toolCall` 块、尾随 `toolResult`/`custom` `message_start` 误清交付物以及延迟 `toolResult` 账本重算三项问题后重新打包 `Phi.app`，在本地项目与远端 `GPU`（SSH）项目上均实测**不调用 `present_files`、不输出 `<!-- phi:deliverables -->`** 仅以 Markdown `Deliverables:` 收尾：底部均稳定渲染 `Delivered files 3 files`（`answer.txt`、`trace.md` 及由 `` `audit_report.md` `` 忽略大小写唯一后缀消歧得到的 `results/scientific_audit/AUDIT_REPORT.md`，同时排除未提及的 `scratch_cache.tmp`），且本地与远端点击 `results/scientific_audit/AUDIT_REPORT.md` 均在 `FilePreviewPanel` 成功打开预览。
