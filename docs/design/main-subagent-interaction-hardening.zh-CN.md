# 主 Agent 与 Subagent 交互加固方案（第一性原理评审与最终设计）

- **日期**：2026-12-07
- **状态**：已完成（核心加固于 `1a02e81a` 落地，第一性原理瘦身与确定性 Hard Lease 演进于 `497501df` 完成）
- **对齐基线**：`docs/roadmap/internal-beta-implementation.md`（P0 多会话执行 / 审批状态稳定性）、`docs/architecture/code-health-guards.md`

---

## 1. 问题本质：第一性原理建模

剥离 UI 表现（主回合卡顿数小时、`echo '=== LIVE ==='` 反复探活、主 agent 与 `Ψ` 同目录并发下载、口头 `agent_steer` 未及时生效）与具体工具名后，Phi 的主/子代理协作本质上是：

> **一个共享可变文件系统（工作区）上的「单协调者—多执行者异步 Actor 系统」（Single-Coordinator, Multi-Worker Actor System over Shared Mutable Storage）。**

在这个模型下，所有已知故障都对应 **5 条分布式系统基础不变量** 的破坏：

| # | 核心不变量 | 当前代码破坏点 | 直接故障表现 |
| --- | --- | --- | --- |
| I1 | **终止静默安全（Termination & Quiescence Safety）**：停止一个执行者必须取消其持有的所有阻塞等待（包括人类审批），并诚实反馈是否已静默退出 | `agent_stop` 不调用 `cancelPendingToolApprovals`，也绕过 Kernel 的 `cancelAgentRunInteractions`；且 `stop()` 在子进程清理与终态落盘前立刻返回 | 子代理卡在审批时与主代理形成**循环死锁**；主代理听从护栏「先 `agent_stop` 再接管」时与垂死子进程抢写 |
| I2 | **无死锁的并发单写者所有权（Conflict-Free Active Write Leases）**：同一时刻只允许一个活跃执行者修改同一输出目标，但不应阻碍顺序交接 | `active-wrapper-guard` 仅单向且 one-shot（拦一次后放行）；子代理无任何兄弟/主代理写冲突感知；`tool.ts` 去重只管 `Wrapper` 不管 `General` | 主代理与 `Ψ` 或两个并发 `General` 同时向 `data/raw_fastq` 写同一批文件，互相覆盖截断 |
| I3 | **诚实的异步消息语义（Steer ≠ Interrupt）**：`steer` 是边界消费的异步邮箱，而非抢占中断；发送方必须知道是否排队阻塞、启动期不能丢、观察者必须可见 | `agent_steer` 盲目返回「已发送」且不暴露队列深度与当前工具阻塞时长；启动期 `record.control` 未就绪直接报错；主代理 steer 不进 Transcript/UI；`/` 开头触发 OMP slash/模板解析 | 主代理以为 `Ψ` 已停手，实际 `Ψ` 正卡在 20 分钟 `bash` 里根本未读；用户切到 `Ψ` 标签页看不到主代理发出的纠偏指令 |
| I4 | **事件驱动优于忙等轮询（Event-Driven Progress Over Busy-Waiting）**：等待长后台任务时协调者必须交回控制权，由运行时完成事件唤醒，而非在前景回合里循环探活 | `agent_wait` 描述/超时文案直接诱导 `"Wait again"`；`ToolLoopGuard` 豁免 `wait/status` 且忽略成功探活；`execution-harness` 跨回合清零 `backgroundJobStarted` 导致**误拦主代理结束回合**；无反守护进程约束 | 主回合挂起 2 小时以上反复执行 `agent_wait` / `bash echo '=== LIVE ==='`；甚至主代理想收口交回控制权时被 harness 强行打回继续跑 |
| I5 | **有界且可观测的自动续跑（Bounded, Observable Wake-Ups）**：既要防止报错死循环，又要支持多阶段长流程，且触达上限绝不静默黑洞 | `MAX_AUTOMATIC_CONTINUATIONS = 5` 不区分「连续报错」和「有效推进」，无空闲完成微批合并，超限后仅写日志静默丢弃 | 多阶段流程第 6 次后台完成后主代理彻底沉默，用户无从得知已暂停 |

---

## 2. 对初版方案的第一性原理批判与修正

初版问题清单抓准了大部分根因，但直接按初版落地会引入新的正确性风险和性能开销。逐项批判与修正如下：

### 修正 A：否定「将正则目录提取升级为全局永久双向硬锁」
- **初版缺陷**：
  1. `extractActiveWrapperTargets` 基于自由文本 `task` 做正则推断，存在非零误判率。若直接升格为不可解除的全局永久硬锁，一旦误提父目录（如把某描述里的目录错当写目标），会导致主代理合法写旁路脚本（如 `scripts/plot.py`）被永久死锁。
  2. 若对「主代理曾经写过的目录」加锁供子代理检查，会破坏最常见工作流——**主代理先写 `samplesheet.csv` / 配置到 `results/run1/`，再派子代理去 `results/run1/` 执行**。主/子冲突只发生在**并发活跃写阶段**，而非历史顺序写。
  3. **性能退化**：当前 [active-wrapper-guard.ts](file:///Users/dengxsh/Downloads/Work/App/Phi/src/main/agent/engine/phi-extension/lib/active-wrapper-guard.ts#L514) 在每次 `tool_call` 上对所有活跃 run 的完整 `task`（最高 20 KB）重跑 10+ 个正则，复杂度为 $O(R \cdot L)$。
- **第一性原理修正**：改为**双层、按 run 缓存的活跃写租约（Two-Tier Active Write Leases）**：
  - **Hard Lease（确定性硬租约）**：来源为（a）派发时显式声明的 `write_paths`（可选结构化字段）或 Wrapper 的 `outdir`；（b）子代理自身实际执行 `write` / `edit` / `multi_edit` / `download_file` 时 O(1) 捕获的精确路径（每 run 上限 64 条归一化目录）。硬租约在持有者结束/停止前**持续强制拦截**，不允许 one-shot 绕过。
  - **Soft Lease（启发式软租约）**：仅在无显式 `write_paths` 时，于 run 启动时**一次性**解析 `task` 并缓存（按 `(runId, taskHash)` 缓存，热路径 $O(1)$ 查表）。拦截后不按 `runId` 永久豁免整个子代理，而是仅在「状态迁移」（调用 `agent_steer` / `agent_stop` / 子代理结束）或对明确非重叠子路径时解除。
  - **作用域边界**：仅针对**当前活跃的执行租约**（活跃 Subagent + 活跃后台 Wrapper/ShellJob），绝不锁定历史已完成回合写过的目录，从而既杜绝 Main ↔ Subagent 与 Subagent ↔ Subagent 并发互踩，又保持 0 历史误杀。

### 修正 B：补齐 Kernel 路径的审批循环死锁（初版遗漏点）
- **审查补充发现**：在 [coordinator.ts](file:///Users/dengxsh/Downloads/Work/App/Phi/src/kernel/agent-runs/coordinator.ts#L95) 与 [L173](file:///Users/dengxsh/Downloads/Work/App/Phi/src/kernel/agent-runs/coordinator.ts#L173) 中，`core.cancelAgentRunInteractions(sessionId, runId, ...)` 仅在 UI 通过 Kernel RPC 调 `agentRuns.stop` 时主动调用，以及在 `onFinish` 时兜底调用。
- 当**主 agent 在 worker 内直接调 `agent_stop`** 时，它直接走 `registry.stop(id)`，绕过了 `coordinator.stop()`：
  - 本地模式漏调 `cancelPendingToolApprovals`；
  - Kernel 模式（本地 + 远程 SSH）同时漏调 `cancelPendingToolApprovals` 与 `core.cancelAgentRunInteractions`；
  - 于是 `onFinish` 等审批结束、审批等 `onFinish` 取消，形成**严格的循环死锁**。
- **第一性原理修正**：在 `AgentRunListener` 增加同步生命周期钩子 `onCancelling?(run: AgentRunSnapshot)`（在 `registry.stop()` 触发 `controller.abort()` 前同步广播），让本地 `subagents.ts` 与远程 `KernelAgentRunCoordinator` 在**同一条事件链**上立刻取消全部挂起审批，单一真源同时修复本地和远程 SSH。

### 修正 C：否定「简单调大 `MAX_AUTOMATIC_CONTINUATIONS`」
- **初版缺陷**：把 5 直接改大到 15 或 20，会让失败重试死循环多烧 3–4 倍 token。
- **第一性原理修正**：把「防失控」与「支持多阶段流水线」解耦为**双预算 + 微批合并 + 显式降级**：
  - **连续失败唤醒预算**：严格限制 `MAX_CONSECUTIVE_FAILURE_CONTINUATIONS = 3`（任一有效成功完成即清零连续失败计数）。
  - **总自动唤醒预算**：`MAX_AUTOMATIC_CONTINUATIONS = 12`（支撑 下载 → 建索引 → 比对 → QC → 下游分析 的完整多阶段自动流转）。
  - **空闲完成微批合并（150ms coalescing）**：当主会话空闲且多个并行子代理几乎同时结束时，用 150ms 短窗口合并为**一次**唤醒，避免连续触发 N 个独立回合和消耗 N 次额度。
  - **触顶必显式告知**：无论触发哪条上限，向会话时间线写入一条本地化 `notice` 事件，绝不静默丢弃。

### 修正 D：补齐「反守护进程化（Anti-Daemon）」与「O(1) 轮询熔断」
- **截图根因补全**：截图中 `Ψ` 被当成 2 小时常驻监控脚本（`watch_and_run_pipeline.py`），主 agent 又在前景持续轮询 `Ψ`，构成**双重忙等**。
- **第一性原理修正**：
  1. 在 `General.md` 和 `leader-prompt.ts` 明确架构边界：**Subagent 是有界任务执行者，不是常驻轮询守护进程**；阶段衔接必须依赖子代理完成退出 → Phi 自动发送 `<phi_agent_run_finished>`，禁止在子代理或主代理中编写 `while True: sleep` 类看门狗脚本替代事件唤醒。
  2. 在 `HarnessTracker` 新增轻量 O(1) **轮询熔断器**，专门针对「连续无状态进展的成功轮询调用」（`agent_wait` 连续超时、`agent_status` 快照指纹不变、有活跃后台任务时的连续只读 `bash` 探活）进行阶梯式介入（提醒 → 软拦截并引导交回回合）。

### 修正 E：兼顾代码效率与 `code-health-guards` 预算
- **热路径零额外分配/正则重扫**：
  - 写租约提取在 `AgentRunRegistry` 入队/启动时预计算并缓存，每次 `tool_call` 只做小集合字符串前缀比较，耗时从毫秒级正则扫描降至微秒级。
  - `currentStepStartedAt`、`pendingSteerCount` 均为 `RunRecord` 上的 O(1) 标量字段，不增加任何轮询或定时 IPC。
- **遵守主进程棘轮护栏**：
  - **严禁增加 `src/main/index.ts` 行数**（当前受 `scripts/check-main-boundaries.mjs` 棘轮约束）；自动续跑双预算与微批合并逻辑抽离到独立模块 `src/main/agent/agents/continuation-policy.ts`，`index.ts` 仅做极简委托（净增 ≤ 0 行）。
  - 所有新建/修改文件严格控制：单文件 ≤ 600 非空行、单函数 ≤ 80 行、圈复杂度 ≤ 15、最大嵌套深度 ≤ 3、参数 ≤ 5，确保 `bun run lint` 零新增 warning。

---

## 3. 最终技术方案详设

### 模块 1：终止与静默保证（`agent_stop` 闭环，P0）

#### 涉及文件
- `src/main/agent/agents/registry.ts`
- `src/main/agent/agents/run-tools.ts`
- `src/main/agent/engine/in-process/subagents.ts`
- `src/kernel/agent-runs/coordinator.ts`

#### 设计要点
1. **`AgentRunListener.onCancelling` 统一解除审批死锁**：
   - `AgentRunRegistry.stop(id, cause)` 在 `record.controller.abort()` 之前，若 `record.snapshot.state === 'running'`，同步触发 `this.notify((l) => l.onCancelling?.({ ...record.snapshot }))`。
   - `subagents.ts` 在子代理 `onAbort` 中**同步**调用 `cancelPendingToolApprovals({ sessionId, agentRunId: runId, reason: 'Agent run stopped' })`，再异步执行 `cleanupSpecialistRunResources(sessionId, runId)`。
   - `KernelAgentRunCoordinator.listener()` 实现 `onCancelling: (run) => this.core?.cancelAgentRunInteractions(sessionId, run.id, 'agent run stopped')`，覆盖主 agent 调 `agent_stop` 时的远程 Kernel 审批取消。
2. **有界静默等待 `stopAndSettle(id, cause, graceMs = 1500)`**：
   - 在 `AgentRunRegistry` 提供异步方法 `stopAndSettle(id, cause, graceMs)`（保留原同步 `stop()` 兼容所有存量调用与单测）：
     - 调用 `this.stop(id, cause)`；
     - 等待 `Promise.race([Promise.all([record.done, cleanupDone]), sleepUnref(graceMs)])`；
     - 返回 `{ stopped: boolean; settled: boolean; state: AgentRunState }`。
   - `agent_stop` 工具在支持 `stopAndSettle` 时优先调用（宽限 1500ms）：
     - 若 `settled === true`：返回 `"Stopped run_X (General) — confirmed cancelled and child processes cleaned up. Safe to take over its target paths."`；
     - 若 `settled === false`：返回 `"Cancellation sent to run_X, still terminating child processes. Check agent_status(id=\"run_X\") before writing to its target paths."`（诚实报告，绝不误导主 agent 抢写）。
   - 同时保留 `registry.isStopping(id)` 状态，防止在 1500ms 宽限窗口内重复派发新任务或误把正在停止的 run 当作可 steer 目标。

---

### 模块 2：双层活跃写租约与双向防互踩（Write Lease Manager，P0）

#### 涉及文件
- 新建 `src/main/agent/agents/write-leases.ts`（独立纯逻辑模块，≤ 300 行，O(1) 缓存与路径前缀匹配）
- `src/main/agent/agents/registry.ts`（持有每个会话的 `WriteLeaseTable`，run 启动注册、工具写路径增量记录、run 终态自动释放）
- `src/main/agent/agents/tool.ts`（支持可选参数 `write_paths?: string[]`，并将派发期重叠检查推广到 **ALL agents**，不再仅限 `Wrapper`）
- `src/main/agent/engine/phi-extension/lib/active-wrapper-guard.ts`（消费预计算租约，区分 Hard/Soft 冲突与状态迁移解锁）
- `src/main/agent/engine/phi-extension/extensions/execution-harness.ts`（主代理调用写租约表 + 记录 `agent_steer` 释放 Soft 告警状态）
- `src/main/agent/engine/in-process/subagents.ts` & `src/main/agent/engine/phi-extension/extensions/specialist-execution-guard.ts`（为子代理接入**兄弟写租约检查** + 写路径 O(1) 观测）

#### 数据结构与算法
```ts
export interface ActiveWriteLease {
  readonly runId: string
  readonly agentName: string
  readonly displayName?: string
  /** 确定性硬租约：显式 write_paths、Wrapper outdir、子代理已观测到的实际写入目录/文件 */
  readonly hardTargets: ReadonlySet<string>
  /** 启发式软租约：从 task 文本一次性提取并缓存的目录（仅在无显式声明或补充覆盖时生效） */
  readonly softTargets: ReadonlySet<string>
  /** Wrapper 工具家族术语（如 fastq、star、deseq2），用于同家族防重 */
  readonly toolTerms: ReadonlySet<string>
  /** 每次 agent_steer 递增，用于允许协调后的软租约放行而不误解硬租约 */
  steerEpoch: number
}
```

#### 核心规则与复杂度
1. **O(1) 预计算与内存上界**：
   - `registerRun(runId, agentName, task, explicitWritePaths)` 仅在 run 进入 `queued/running` 时执行一次路径归一化与正则提取。
   - 子代理执行 `write` / `edit` / `multi_edit` / `download_file` 时，通过 `observeWriteTarget(runId, path)` 追加到 `hardTargets`（每 run 最多保留 64 个归一化路径/父目录，超限自动收敛到公共父目录，内存严格有界）。
   - `finish()` 时 `releaseRun(runId)` 立即删除条目，零内存泄漏。
2. **冲突策略矩阵**：
   | 发起方 → 冲突目标持有者 | 命中 Hard Lease | 命中 Soft Lease |
   | --- | --- | --- |
   | **新派发 Subagent**（任意 agent）→ 活跃 Subagent | **拦截派发**（在 `tool.ts` 直接拒掉，引导 `agent_status` / `agent_steer` / `agent_stop`） | 仅当 `Wrapper` 同 ID/同目标时拦截；`General` 命中相同显式目录时拦截 |
   | **Main** → 活跃 Subagent | **持续拦截直到 owner 结束或 `agent_stop`**（绝不 one-shot 放行） | 首次拦截；仅在 Main 调用 `agent_steer(owner)` 递增 `steerEpoch` 后，允许本轮放行一次（避免正则误报导致死锁） |
   | **Subagent A** → 活跃兄弟 Subagent B | **持续拦截**，要求返回 `status: "blocked"` 或避开兄弟目录 | 不对子代理施加软正则硬拦（避免误杀），仅附带一次性 `additionalContext` 提醒兄弟目录占用 |
   | **只读检查**（`read`/`grep`/`glob`/只读 `bash`） | **始终放行** | **始终放行** |
3. **热路径性能**：每次 `tool_call` 遍历活跃 run（上限 `maxConcurrent = 4`），检查归一化路径前缀（平均 2–5 条），总开销 **< 0.05 ms**，完全消除每次重扫 20 KB `task` 的正则开销。

---

### 模块 3：`agent_steer` 诚实回执、启动期缓冲、安全封装与 UI 同步（P0）

#### 涉及文件
- `src/main/agent/agents/registry.ts`
- `src/main/agent/agents/runner.ts`
- `src/main/agent/agents/run-tools.ts`
- `src/main/agent/agents/run-host.ts`
- `src/main/agent/engine/in-process/agent-run-notices.ts`
- `src/main/ipc/agent-ipc.ts` & `src/main/agent/agents/agent-run-control-request.ts`
- `src/shared/kernel-protocol/host-capabilities.ts`（注册 `agentRun.steered` host capability）

#### 设计要点
1. **消除启动竞态（Buffered Steer）**：
   - `RunRecord` 新增 `bufferedSteers: Array<{ message: string; source: 'user' | 'main_agent' }>`、`pendingSteerCount: number`、`currentStepStartedAt?: number`。
   - 当 `state === 'queued'` 或 `state === 'running'` 但 `record.control` 尚未绑定时，`registry.steer(id, message, source)` 将消息压入 `bufferedSteers` 而不是抛 `cannot be steered`；`onControl` 注册时立即按顺序 flush 到 `control.steer()`。
2. **防止 `/` 前缀误触发 OMP Slash 命令/模板展开**：
   - 在 `runner.ts` 的 `control.steer` 实现中，对发往 `session.steer()` 的文本统一封装：
     ```ts
     const payload = `<phi_steer source="${source}">\n${text}\n</phi_steer>`
     ```
     由于 `payload` 恒以 `<` 开头而非 `/`，在 OMP 侧同时绕过了 `#lr(e)`（slash 命令解析）和 `$ue(e)`（prompt template 展开），并清晰向子代理标明指令来源（`main_agent` vs `user`）。
3. **精确追踪消费状态与诚实回执**：
   - `runner.ts` 监听 `tool_execution_start`（记录 `currentStepStartedAt = clock()`）与 `tool_execution_end`（清空 `currentStepStartedAt`），并监听 `message_end`（当 `message.role === 'user'` 且 `(message as { steering?: boolean }).steering === true` 时回调 `onSteerConsumed()`，使 `pendingSteerCount = Math.max(0, pendingSteerCount - 1)`）。
   - `agent_status` 输出增加：
     - 当前步骤运行时长：`doing: bash curl ... (running 12m34s)`
     - 待消费纠偏数：`pending steers: 1 (queued until current tool finishes)`
   - `agent_steer` 返回值根据当前状态给出诚实提示：
     - 若子代理当前工具已运行 ≥ 30s，明确提示：`Note: run_X has been inside <lastStep> for <dur>; steer is queued and will NOT interrupt this running command. Call agent_stop(id="run_X") if you need immediate cancellation.`
4. **主代理与用户 steer 统一进 UI 与 Transcript（零重复写入）**：
   - `AgentRunListener` 新增 `onSteered?(run: AgentRunSnapshot, entry: { text: string; source: 'user' | 'main_agent'; createdAt: string })`。
   - `agent-run-notices.ts` 将 `onSteered` 排入该 `runId` 现有串行队列，通过 `AGENT_RUN_HOST_METHODS.steered` 上报 `run-host.ts`。
   - `run-host.ts` 的 `handleSteered` 统一持久化 `agent_execution_steered`（携带 `source` 字段）并调用 `deps.transcript?.recordSteer(...)`。
   - `agent-ipc.ts` 侧移除重复的 `recordAgentSteer` 写入（或仅在远端旧内核不支持 `agentRun.steered` 时降级兜底），彻底统一用户与主代理两条 steer 链路。

---

### 模块 4：消除长轮询僵局、跨回合误判与守护进程化（P1）

#### 涉及文件
- `src/main/agent/agents/run-tools.ts`
- `src/main/agent/agents/leader-prompt.ts`
- `resources/agents/General.md`
- `src/main/agent/engine/phi-extension/extensions/execution-harness.ts`
- `src/main/agent/engine/phi-extension/lib/execution-harness.ts`
- `src/main/agent/engine/phi-extension/lib/active-wrapper-guard.ts`

#### 设计要点
1. **修复 `execution-harness.ts` 跨回合误判（立即止血）**：
   - 在 `onSessionStop` 中先取 `const activeRuns = this.resolveActiveWrapperRuns()`，传给 `inspectPrematureStop` 的 `backgroundJobStarted` 改为 `this.backgroundJobStarted || activeRuns.length > 0`。
   - 结果：任意后续回合中，只要仍有存活的后台子代理，主代理如实回复进度并声明后台仍在运行即可正常结束回合，不再被 `UNBACKED_BACKGROUND_CLAIM_RE` 误拉回循环。
2. **推广孤儿检查到所有后台子代理**：
   - 将 `inspectOrphanWrapperOnStop` 推广为检查所有活跃后台子代理（`Wrapper` + `General` + specialist）：若主代理声称任务已完成却未提及任何活跃 `runId` / 等待表述，触发一次性收口提醒，防止 `General` 在后台无主空转。
3. **修正 `agent_wait` 文案并建立 O(1) 轮询熔断器**：
   - `run-tools.ts`：将 `agent_wait` 的工具描述和超时输出改为明确引导**结束当前回合等待 `<phi_agent_run_finished>`，禁止循环调用 `agent_wait`**，并默认将超时上限说明为仅用于短暂同步屏障。
   - 在 `HarnessTracker` 新增轻量 `pollStreak` 状态（仅 3 个标量字段，O(1)）：
     - 追踪活跃后台任务期间连续发生的无进展轮询：（a）`agent_wait` 超时返回 `still running`；（b）`agent_status` 返回相同 `(state, lastStep)` 摘要；（c）含 `sleep` / `ps` / `echo` 等只读探活 `bash` 且无状态修改调用穿插。
     - 连续 2 次 `agent_wait` 超时或 4 次无进展探活 → 注入 `<phi_execution_harness>` 强提醒「请立即汇报当前进度并结束回合，等待 Phi 通过 `<phi_agent_run_finished>` 自动唤醒」。
     - 再次相同轮询（第 3 次 `agent_wait` 超时或第 6 次无进展探活）→ 软拦截该调用，强制把控制权交回模型生成收口回复。
     - 任一状态变更调用（`agent_steer` / `agent_stop` / 写文件 / 启动新子任务）或子代理状态变化立即清零 `pollStreak`。
4. **反守护进程契约（Prompt 护栏）**：
   - `General.md` 明确规定：*"You are a bounded task worker, not a persistent daemon. Do not write infinite `sleep`/watch loops (such as `watch_and_run_pipeline.py`) to monitor external processes or trigger downstream stages; complete your assigned bounded step and exit so Phi notifies the main agent via `<phi_agent_run_finished>`."*
   - `leader-prompt.ts` 同步明确：禁止派发「持续监视器」类长驻子代理，阶段串联交由 `<phi_agent_run_finished>` / `<phi_wrapper_run_finished>` 驱动。

---

### 模块 5：双预算自动续跑 + 微批合并 + 触顶显式通知（P2）

#### 涉及文件
- 新建 `src/main/agent/agents/continuation-policy.ts`（≤ 200 行，封装双预算状态机与 150ms 微批合并器）
- `src/main/agent/agents/run-continue.ts`
- `src/main/agent/wrappers/composition/job-continue.ts`
- `src/main/index.ts`（用 `continuation-policy.ts` 替换内联 `automaticContinuations` Map 和 `wakeConversation` 分散判断，**净行数持平或减少**）

#### 设计要点
1. **双预算状态机（Per-Session）**：
   ```ts
   interface ContinuationBudgetState {
     totalAutomaticCount: number          // 上限 12
     consecutiveFailureCount: number      // 上限 3；任意成功完成事件归零
   }
   ```
   - 失败事件定义：`agent_run_finished` (`state === 'error'`)、`wrapper_run_finished` (`state === 'failed'`)、`shell_job_finished` (`state === 'failed'`).
   - 真实用户输入到来时，双计数同时归零。
2. **空闲微批合并（150ms Coalescing）**：
   - 当会话空闲且收到完成事件时，先挂一个 150ms（`unref`）短计时器收集同一批次的并行完成事件；若期间主会话变为忙碌，自动并入 `pendingContinuations`。避免 3 个并行子代理同时结束时连发 3 个唤醒回合。
3. **显式触顶通知（绝不静默丢弃）**：
   - 当命中 `consecutiveFailureCount >= 3` 或 `totalAutomaticCount >= 12` 时：
     - 向会话时间线持久化并广播一条本地化 `notice` 事件（中英文），说明暂停原因（例如：「已连续发生 3 次后台任务失败，Phi 已暂停自动续跑，请查看结果后回复继续」或「自动续跑已达 12 次上限，后台任务已完成，请回复继续」）。
     - 同一连续沉默周期内只发一次触顶通知，避免刷屏。

---

## 4. 架构合规与效率核对清单

| 检查项 | 约束标准 | 本方案保障 |
| --- | --- | --- |
| `src/main/index.ts` 棘轮 | 行数不允许增长 | 抽离 `continuation-policy.ts`，`index.ts` 净增 ≤ 0 行 |
| 文件与函数体量 | 单文件 ≤ 600 行，单函数 ≤ 80 行，复杂度 ≤ 15 | 写租约与续跑策略均拆分为独立小模块（200–300 行），不堆砌进现有大文件 |
| 引擎边界 | `scripts/check-engine-boundary.mjs` | OMP 专属封装仅在 `runner.ts`（已有 `AgentSessionLike` 抽象）内完成，不泄露 SDK 类型 |
| 本地与远程一致性 | Local Kernel & Remote SSH 行为一致 | 全部状态机位于 `agents/` + `in-process/` + `kernel/agent-runs/` 共享主干；`rpc-entry.ts`（实验只读路径）保持不动并注明不依赖其承载生产多代理 |
| 热路径性能 | 每次 `tool_call` 增加耗时 < 0.1 ms | 写租约按 run 预计算 + 缓存；`pollStreak`、`pendingSteerCount`、`currentStepStartedAt` 全 O(1) 标量维护；无额外定时轮询 |

---

## 5. 分阶段实施与验收测试矩阵

建议分 **2 个独立 PR / 批次** 推进，每批均需通过 `bun run lint`、`bun run check:architecture`、`bun run check:main-boundaries` 及定向与全量回归测试：

### Batch 1（P0：终止安全 + 写租约 + Steer 闭环）
1. **`tests/phi-agent-runs.test.ts`**：
   - `agent_stop` 在子代理挂起审批时同步取消审批并进入 `cancelled`（不挂死）。
   - `agent_stop` 在宽限期内等待子代理结算并区分返回 `confirmed cancelled` vs `still terminating`。
   - `agent_steer` 在 `queued` 与 `starting`（`onControl` 未就绪）窗口缓冲并在就绪后按序送达。
   - `agent_steer` 封装 `<phi_steer>` 避免 `/` 开头触发 slash/模板解析；长耗时工具（>30s）返回诚实阻塞警告；`message_end(steering)` 后 `pendingSteerCount` 归零。
2. **`tests/write-leases.test.ts`（新增）**：
   - Hard Lease 持续拦截 Main 第二次/第 N 次对同目录的写操作（非 one-shot），直到 `agent_stop` 或 `finish`。
   - Soft Lease 拦截后在 `agent_steer` 递增 `steerEpoch` 后允许协调放行，不死锁。
   - 双 `General` 派发重叠 `write_paths` 时在派发期拦截；子代理 A 尝试写入子代理 B 的 Hard Lease 时被拦截；历史已完成回合写过的目录绝不误拦。
   - 基准断言：20 KB `task` 下 1000 次 `checkOverlap` 复用缓存无重复全量正则解析。
3. **`tests/subagent-transcript-pipeline.test.ts`**：
   - 主代理调用 `agent_steer` 后，父会话记录 `agent_execution_steered(source='main_agent')`，子代理 Transcript 持久化对应 `user_message(steered=true)`，且用户 UI steer 不重复双写。
4. **`tests/kernel-agent-runs.test.ts`**：
   - 远端/本地 Kernel 会话下主代理调 `agent_stop` 同步触发 `core.cancelAgentRunInteractions`。

### Batch 2（P1 + P2：轮询熔断 + 跨回合 Harness + 双预算续跑）
1. **`tests/execution-harness.test.ts`**：
   - 跨回合场景：第 1 回合启动后台 `General`，第 2 回合主代理回复「Ψ 正在后台运行」结束回合，不再触发 `unbacked_background_claim`。
   - 孤儿检查覆盖 `General`（不仅限 `Wrapper`）。
   - 轮询熔断器：连续 `agent_wait` 超时 / 连续无变化 `agent_status` / 只读探活触发提醒与软拦截；插入 `agent_steer` 或状态变化后计数清零。
2. **`tests/phi-agent-run-wake.test.ts`**：
   - 连续 3 次失败触发失败上限并写出用户可见 `notice`；中间夹杂成功则重置连续失败计数，允许总计最多 12 次有效推进。
   - 空闲状态下 150ms 内到达的 3 个完成事件合并为 1 次唤醒、仅消耗 1 次额度。
