# 运行存活性与审批链路审计

- 审计日期为 2026-12-08。
- 代码基线为 `525659ea`（`main`），回顾范围为 `4cbb78e9..525659ea`。
- 核查覆盖桌面会话经 Kernel 运行本地及 SSH 工具的审批、取消、重连，以及关联的 Helper RPC、Host 服务和 Wrapper SSH 队列。事故数据沿用原复盘摘录。本次复核使用本地源码和测试。

## 1. 决策

**升级可行，建议按独立变更分批合入。** 将 SSH 桌面桥接 MCP 的 `ask` 审批缺口、审批交付与恢复、取消后仍可能派发的操作，以及无法结算的本地等待列为 beta 放行门槛。关于普通 SSH 工具的 `auto` 偏差，先用现行入口的对照测试确认。原案中的原生工具改类会被现有保护阻断。统一限制整次运行时长及批量改类 Host 能力会误伤人工审批或正常长任务。

本次确认了一项范围明确的权限缺口，其他主要发现集中在请求交付、取消、终态收敛和审计归属。权限结论限于已检查的 SSH 桌面桥接 MCP 路径，适用条件见第 4 节。已关闭的 SSH 客户端仍可能派发排队操作，属于高优先级的副作用控制缺陷。

[内部 beta 路线图](../roadmap/internal-beta-implementation.md#p0-approval-state)要求项目权限策略实时生效、后台审批可见、停止只影响目标会话，并保留人工审批的等待语义。此次升级沿用现有 Kernel 协议、回放和快照，优先修已在使用的链路。

## 2. 事故中能确认什么

| 原复盘证据 | 可支持的判断 |
| --- | --- |
| Phi 主进程 PID 88998、SSH ControlMaster PID 63654 和 attach PID 63684 在检查时均存活 | 进程存在不足以证明通道、Worker 或请求仍在推进。 |
| manifest 在 `02:57:40.792Z` 后没有更新，至 `06:21:08Z` 约 3 小时 23 分 | 长时间没有可见进度。 |
| 约 93 分钟运行中，约 40 分钟落在已记录的 `approval_requested → approval_approved` 区间，最长一段 12 分 45 秒 | 人工排队是已发生的主要耗时之一。需要逐条核对有效权限模式、项目边界和审批来源，才能判断有多少属于多余审批。 |
| 已完成的 bash 用时 0.35–24 秒。最后一条 bash 在 `02:57:36.420Z` 开始、`02:57:36.775Z` 成功返回 | 已记录的 bash 执行耗时解释不了后面的停滞。该条 bash 缺少审批记录，值得按生效策略和事件路由核对。 |

最后一条模型思考以 “Now write trace.md.” 结尾，随后记录的是 bash 工具的成功返回。摘录里缺少 `write` 的工具开始、审批请求和模型后续事件。思考文本只能证明模型曾表达写入意图。候选故障点仍包括模型后续响应、工具调用构造、Worker 发布、Kernel 回放及桌面接收。

`markNeedsApproval` 在找不到 main 的 active run 时会提前退出，它负责写时间线和 manifest。调用方在它返回后仍执行 `waitForApproval`，Kernel 另有审批事件投影。因此，缺失账本记录不能证明请求从未到达 main，也不能把该分支定为本次事故根因。[session-runner-registry.ts:446](../../src/main/agent/session/session-runner-registry.ts#L446)、[tool-approval.ts:665](../../src/main/agent/tool-approval.ts#L665)、[kernel-event-projection.ts:146](../../src/main/agent/engine/kernel-event-projection.ts#L146)

当前 Kernel Worker 会主动延长 OMP 的工具调用 handler 预算，审批主要依赖桌面答复、取消和断连恢复来结算。原文引用的 `ctx.ui.confirm` 属于另一条 RPC 扩展。排查当前入口时需以 Worker 发出的 `approval.requested` 和实际 Worker 接收的答复为证据。[settings.ts:219](../../src/main/agent/engine/in-process/settings.ts#L219)、[session-creation.ts:141](../../src/main/agent/engine/in-process/session-creation.ts#L141)、[outbound.ts:87](../../src/kernel/worker/outbound.ts#L87)

## 3. 升级的设计约束

| 阶段 | 成功条件 | 失败或退出语义 |
| --- | --- | --- |
| 排队、机器请求交付、控制器重连和状态对账 | 收到与当前请求及归属匹配的结果，或由快照确认状态 | 分阶段设置期限和取消。发出前可明确取消，发出后缺少证据时标明“结果未确认”。 |
| 人工审批已交付 | 用户决定，决定与会话、运行及工具调用匹配 | 保持等待并可见。用户停止、所属运行取消或控制器恢复失败走现有取消或恢复规则。 |
| 有副作用的执行 | 最终结果可证实，或拿到可查询的作业标识 | 使用该操作的取消协议或按标识对账。仅凭回执超时不得重发写入、提交作业或其他副作用操作。 |

每个等待应有明确的所有者，负责状态、清理、迟到结果和关闭语义。用户决定、桌面登记、Kernel 接收决定、Worker 实际接收和工具执行完成是不同事实。日志和 UI 应按已有标识区分这些事实。桌面停止等待时，远端是否已停止仍需独立确认。

## 4. 核查结果与整改

### P0 · 审批交付、回放与归属

1. **审批答复可能在送达前被标为已结算。** 桌面路由先移除审批归属，再检查 driver 是否仍可用并发送。driver 对部分断连错误直接返回。Kernel tracker 也在调用业务处理器之前移除 pending 并记为已答，Worker 侧 `toolApproval.result` 在重复答复时直接报 `INVALID_PARAMS`，且 `session.snapshot` 当前不含 `pendingApprovals`。交付失败时，现有流程无法区分 Worker 已应用决定、尚未应用和结果未知。整改应保留同一审批 ID 的待确认决定；Kernel tracker 改为 `pending -> delivering -> answered / cancelled` 三态机（保留并发防重，投递异常时回退 `pending`），并记录已结算 `(approvalId, decision)` 以支持同决定幂等应答（冲突决定显式拒绝），或在 `session.snapshot` 暴露当前 pending 审批列表供权威对账。桌面重连续送前必须校验 `kernelInstanceId` 一致且期间未触发用户停止/取消，确认应用结果后再清理交付状态；涉及跨端协议语义扩展时通过 `greeting.protocol.minor` 协商并对旧 Kernel 优雅降级。[session-routing-engine.ts:592](../../src/main/agent/engine/session-routing-engine.ts#L592)、[kernel-routed-session-driver.ts:321](../../src/main/agent/engine/kernel-routed-session-driver.ts#L321)、[kernel-routed-session-driver.ts:372](../../src/main/agent/engine/kernel-routed-session-driver.ts#L372)、[protocol/index.ts:524](../../src/kernel/protocol/index.ts#L524)、[approval-tracker.ts:25](../../src/kernel/host/approval-tracker.ts#L25)、[worker/index.ts:588](../../src/kernel/worker/index.ts#L588)、[worker/index.ts:626](../../src/kernel/worker/index.ts#L626)
2. **回放补发存在漏窗与重复污染，且桌面丢失了协议审批主键。** Kernel 在 hello 记录当时的 pending ID，订阅遇到 `REPLAY_GAP` 时跳过环形缓冲区，再按该集合补发，导致 hello 与订阅之间新增的 pending 审批被遗漏；无缺口时又会经 `emitEvent` 重复发送并分配新 `seq` 污染环形缓冲。同时桌面在 `runtime-tool-approval.ts` 丢弃了协议 `approvalId`，`tool-approval.ts` 重新生成展示 UUID，造成去重、取消撤回与账本三处脱节。整改应在 `enableLiveEventsAfterReplay` 时以当前 `this.approvals` 为准，仅向当前连接定向补发本次 replay 未覆盖的 pending 审批（不重复写入全局 replay 缓冲）；桌面将协议 `approvalId` 直接透传为规范主键（仅无协议 ID 时生成 UUID），按单一主键和归属去重，并让取消后的迟到事件直接失效。现有回放测试覆盖的是 hello 时已存在的审批。[protocol/index.ts:587](../../src/kernel/protocol/index.ts#L587)、[protocol/index.ts:669](../../src/kernel/protocol/index.ts#L669)、[protocol/index.ts:942](../../src/kernel/protocol/index.ts#L942)、[protocol/index.ts:1038](../../src/kernel/protocol/index.ts#L1038)、[routed-host-registry.ts:98](../../src/main/agent/engine/routed-host-registry.ts#L98)、[runtime-tool-approval.ts:44](../../src/main/agent/runtime/runtime-tool-approval.ts#L44)、[tool-approval.ts:594](../../src/main/agent/tool-approval.ts#L594)、[kernel-lifecycle-protocol.test.ts:455](../../tests/kernel-lifecycle-protocol.test.ts#L455)
3. **审批账本可静默漏记，也缺少请求侧 run 归属校验。** Worker 发出的事件帧可携带 `runId`，桌面投影只传 payload。`markNeedsApproval` 随后按 `sessionId` 找当前 active run。没有 run 就跳过记录，有 run 则按当前 run 记账。应在 Kernel 路由保留原始会话、run 或子代理归属，沿用上述单一规范 `approvalId` 主键，记账时用请求身份校验。合法 detached 子代理走自己的归属。身份已失效的请求按协议显式结算，收到 Kernel 取消事件时按规范 `approvalId` 撤下待办。身份仍有效但本地投影缺失的请求先对账。诊断记录 ID、阶段和原因，避免把工具正文、命令或密钥写进新增日志。[outbound.ts:87](../../src/kernel/worker/outbound.ts#L87)、[kernel-event-projection.ts:146](../../src/main/agent/engine/kernel-event-projection.ts#L146)、[session-runner-registry.ts:446](../../src/main/agent/session/session-runner-registry.ts#L446)

**验收**：同一 pending ID 在重连和回放缺口后只显示一次。覆盖决定前断线、Worker 已应用但回执丢失、断连期间点击停止后重连不续送原 `approved`、跨 `kernelInstanceId` 重连不重放旧决定、新桌面连旧 Kernel 降级兼容、旧 run 结束后迟到事件、后台子代理归属及人工审批期间停止。每项断言 Worker、桌面和记录的最终状态一致或明确为未确认，工具副作用至多执行一次。

### P0 · 修复可写 Desktop MCP 的 `ask` 审批缺口

SSH Kernel 桌面桥接工具标记为 `approval: 'write'`。审批请求跨 Worker 边界时未带该分类，桌面只查询已知脚本工具的分类和少量固定的高风险工具名称。对于已配置、可写、未命中这些分支且没有独立宿主确认的 Desktop MCP 工具，当前路径会跳过项目的 `ask` 弹窗。Desktop MCP broker 已校验会话绑定、工具签名和在途调用 ID，这些校验不能代替项目权限判断。该静态证据与能力设计所声明的 MCP `ask` 行为有差异。[desktop-mcp-host-tools.ts:100](../../src/main/agent/engine/in-process/desktop-mcp-host-tools.ts#L100)、[outbound.ts:104](../../src/kernel/worker/outbound.ts#L104)、[main/index.ts:2239](../../src/main/index.ts#L2239)、[tool-approval.ts:533](../../src/main/agent/tool-approval.ts#L533)、[desktop-mcp-broker.ts:180](../../src/main/agent/engine/kernel-host/desktop-mcp-broker.ts#L180)、[能力设计第 4.2 节](first-class-capability-primitives.zh-CN.md#42-安全审批与只读隔离零回归)

审批分类从桌面已验证的会话工具目录按 `sessionId`/`kernelSessionId` 隔离查询（`classifyLocal` 传入会话上下文，避免跨会话同名工具互相污染）。审批在有执行期限的 `mcp.desktop.call` 之前完成，并在 `desktop-mcp-broker.ts` 的 `mcp.desktop.call` 入口执行 **fail-closed 校验**：消费绑定 `kernelSessionId + toolCallId + name + signature + inputDigest` 的一次性许可票据（或在实时策略无需弹窗时校验策略），同时以 `(bindingId, toolCallId)` 短期受理/终态记录阻断断连后 `hostRequests.resume()` 重发造成的写型 MCP 双写。继续保留宿主的强制确认和已有隔离。用无副作用的模拟 MCP 工具覆盖 `ask` 下先确认再执行、拒绝后执行次数为零、实时切换 `auto` 后按策略执行、目录或参数变化后旧许可失效、跨会话同名工具互不干扰，以及断连重发不触发二次执行。[app-kernel-desktop-services.ts:350](../../src/main/agent/app-kernel-desktop-services.ts#L350)、[desktop-mcp-broker.ts:180](../../src/main/agent/engine/kernel-host/desktop-mcp-broker.ts#L180)、[host-capabilities.ts:1063](../../src/shared/kernel-protocol/host-capabilities.ts#L1063)

### P0 · 按真实入口验证普通 SSH 工具的权限策略

当前桌面会话创建入口对本地和 SSH 都使用 `useRpc = false` 的创建分支。SSH 工具仍由远端 Kernel 执行，Worker 把审批判断交给桌面。桌面 handler 在工具调用时读取当前会话权限，项目设置 IPC 会更新现有会话的 manifest。标准创建路径的 `enableToolApproval` 表示安装审批桥接，实际是否弹窗由策略和调用上下文决定。[agent-session-creation.ts:484](../../src/main/session-runtime/agent-session-creation.ts#L484)、[runtime-adapter.ts:1025](../../src/main/agent/runtime/runtime-adapter.ts#L1025)、[session-creation-approvals.ts:168](../../src/main/agent/session/session-creation-approvals.ts#L168)、[session-resolution.ts:150](../../src/main/session-runtime/session-resolution.ts#L150)、[projects-ipc.ts:172](../../src/main/ipc/projects-ipc.ts#L172)

原案引用的另一条 RPC 扩展确实按工具名分类。其 `nativeRisky` 保护明确拒绝将原生写入或命令当作 `read` 放行，照原案修改会让这些调用被阻断。当前桌面入口会对项目外操作单独判断。能力安装、浏览器高风险操作及子代理各自的审批和限制应继续独立生效。[rpc-entry.ts:544](../../src/main/agent/engine/phi-extension/rpc-entry.ts#L544)、[rpc-tool-approval.ts:84](../../src/main/agent/engine/phi-extension/extensions/rpc-tool-approval.ts#L84)、[tool-approval.ts:635](../../src/main/agent/tool-approval.ts#L635)

**验收**：对本地和 SSH 的同类调用做对照。检查项目内安全写入与命令在默认 `ask` 和实时切换后的 `auto`、`full` 下遵循既有策略。覆盖既有会话、同实例重连、恢复入口、项目外写入、权限拒绝和子代理。按有效模式及审批类型计数。若标准入口已有正确行为，关闭“远程全量忽略 auto”这一假设，并单独修复实测有偏差的入口。

### P0 · Helper 取消与共享 SSH 队列

| 已确认缺陷 | 最小修复 |
| --- | --- |
| Helper `request` 先写请求再绑定信号。abort 只发送另一条可能无回执的 `exec.cancel`，原 pending 继续等待。连接关闭会清理 pending，远端挂住而连接仍在时无此出口。[helper-rpc.ts:82](../../src/main/agent/workspace-host/helper-rpc.ts#L82) | 发送前检查取消。发送后的 abort、响应、断连和 RPC 期限共用一次性结算与清理路径。取消通知独立限时；若连控制面 `exec.cancel` 也超时无回执，触发 helper 连接级 `fail()` / 熔断重建，避免复用 stdio 通道陷入“局部脱困、全局假活”。保留调用方的结构化取消语义，区分“尚未发送”和“可能已开始”。对写入和后台启动先对账再决定后续操作。[helper-host.ts:151](../../src/main/agent/workspace-host/helper-host.ts#L151) |
| Wrapper 的共享 SSH 客户端关闭时，外层 `Promise.race` 会返回关闭错误，但已排队的底层回调仍在共享连接上，之后取得配额可能执行；且每次命令都在未决 `closedSignal.promise` 上挂载 `Promise.race`，长会话存在 Promise 链内存泄漏。底层命令本身通常已有超时，主要缺口在队列等待和关闭后的派发。[shared-ssh-connection.ts:82](../../src/main/agent/wrappers/shared-ssh-connection.ts#L82)、[shared-ssh-connection.ts:158](../../src/main/agent/wrappers/shared-ssh-connection.ts#L158)、[shared-ssh-connection.ts:212](../../src/main/agent/wrappers/shared-ssh-connection.ts#L212) | 将客户端关闭信号和调用信号透传到队列并彻底移除外层 `Promise.race(..., closedSignal.promise)`；等待队列改用保序 `Set` 支持取消时 O(1) 摘除、清理监听器，并在分配配额与派发前确认有效性。排队超时独立于执行超时。保持同一服务器的连接复用，关闭一个客户端只清理它拥有的任务。 |

**验收**：调用前已取消时没有发送帧。忽略取消回执时本地仍能结算，控制面 `exec.cancel` 超时触发连接熔断重建，迟到响应不恢复已清理状态。SSH 配额全满时关闭或取消一个排队调用，释放配额后该调用的执行次数仍为零，其他客户端继续推进，高频调用后无未释放 listener 或 Promise 残留。使用本地替身采集队列深度和取消清理耗时。

### P0 · 内核运行和恢复的终态收敛

`waitForRun` 由完成事件或现有快照对账结算。关闭、控制器被替换、重连耗尽没有统一收敛这些等待项。恢复尝试虽有次数限制，但 `events.subscribe`、`session.snapshot` 等请求经无本地期限的 Kernel client 发送，单次尝试挂住就无法进入下一次。另有完成先于等待注册的合法顺序。当前实现会为没有等待方的完成事件创建条目，回放历史终态会增加这类条目。[kernel-execution-host.ts:133](../../src/main/agent/engine/kernel-execution-host.ts#L133)、[kernel-execution-host.ts:244](../../src/main/agent/engine/kernel-execution-host.ts#L244)、[kernel-execution-host.ts:335](../../src/main/agent/engine/kernel-execution-host.ts#L335)、[kernel-client/index.ts:206](../../src/main/agent/engine/kernel-client/index.ts#L206)、[kernel-session-factory.ts:756](../../src/main/agent/engine/kernel-session-factory.ts#L756)

按 Kernel 实例、会话和已接受的 run 将 `KernelExecutionHost.runs` 拆分为活跃 `waiters` 与有界容量的早到终态缓存（FIFO/LRU 上限）。保留同实例重连快路径和现有断连宽限；当同实例恢复期 `session.snapshot` 撞上 `admittingRuns` 返回 `SESSION_BUSY` 时做有限退避重试，避免误降级到全量 `session.open`。给机器 RPC 和恢复阶段**按方法类别分档设期限**（`kernel.hello`、`events.subscribe`、`session.snapshot`、`approval.respond` 等控制/恢复 RPC 用短期限；`session.open` 与资源同步用中期限；`agentRuns.wait` 等显式长等待由自身参数或 `AbortSignal` 控制，禁止在 `KernelProtocolClient.sendRequest` 一刀切超时），所有定时器调用 `unref()` 并在正常结算或关闭时立即清理。在关闭、失去归属或恢复耗尽时清理本地等待。优先用现有回放和快照确认状态。仍无法证明远端终态时显示中断或结果未确认。健康连接中已交付的人工审批和合法长任务继续运行。[kernel-execution-host.ts:204](../../src/main/agent/engine/kernel-execution-host.ts#L204)、[kernel-session-factory.ts:769](../../src/main/agent/engine/kernel-session-factory.ts#L769)、[kernel-routed-session-driver.ts:282](../../src/main/agent/engine/kernel-routed-session-driver.ts#L282)、[worker/index.ts:591](../../src/kernel/worker/index.ts#L591)、[protocol/index.ts:313](../../src/kernel/protocol/index.ts#L313)

**验收**：覆盖完成先到、重复完成、快照恢复、`SESSION_BUSY` 退避重试、同实例重连、实例变化、对端无响应、合法长等待 RPC（如 `agentRuns.wait`）和正常长任务。结束后 waiters、定时器和早到终态缓存回到预期边界。网络异常后禁止隐式重跑有副作用的请求。

### P1 · 权限查询热路径与 Host 请求按阶段收口

- **权限查询热路径去全量扫盘（低风险高收益，前移至批次 1 顺手合入）。** `shouldGate()` 在每次 `tool_call`（含 `auto`/`full` 模式下无需弹窗的调用）都会解析会话权限，而 `session-resolution.ts` 即使已知 `phiSessionId` 仍同步枚举、读取并排序全部 manifest，历史增长时直接阻塞主进程事件循环。改为直接复用 `findPhiSessionById(phiSessionId, { requireRegistryDirectory: true })` 将 O(N) 同步扫盘降为 O(1)，保留缺失、损坏和兼容路径的回退行为。用实际或合成历史规模测量主进程查询耗时和事件循环延迟，验证收益。[session-creation-approvals.ts:177](../../src/main/agent/session/session-creation-approvals.ts#L177)、[session-resolution.ts:93](../../src/main/session-runtime/session-resolution.ts#L93)、[session-store.ts:874](../../src/main/agent/session/session-store.ts#L874)、[session-store.ts:906](../../src/main/agent/session/session-store.ts#L906)

`host-request-manager` 只为 `service` 开启期限计时，并拒绝缺少期限的 service 定义。原案建议批量改类，但 `browser.execute` 在高风险操作中可能等确认，`environments.build/request` 含人工确认，`capabilities.install` 也可能等审批或认证。全局 `hostRequestTimeoutMs` 当前优先于能力声明，设置单一默认值会覆盖该能力原有的长短期限。[host-request-manager.ts:224](../../src/kernel/host/host-request-manager.ts#L224)、[host-capabilities.ts:710](../../src/shared/kernel-protocol/host-capabilities.ts#L710)、[browser-workspace-agent-action.ts:315](../../src/main/browser/browser-workspace-agent-action.ts#L315)、[env-build-tool.ts:72](../../src/main/agent/content/env-build-tool.ts#L72)、[env-request.ts:309](../../src/main/agent/content/env-request.ts#L309)、[capability-tools.ts:57](../../src/main/agent/packages/capability-tools.ts#L57)

保留明确的人工阶段。逐个核对 `skills.run`、`notebookTool.execute` 和 `wrapperJob.start` 的实际动作、已有执行限额、取消传递和断连重发语义。给纯机器阶段配置与操作相称的期限。长作业提交以返回可追踪句柄为边界。Host 一侧在重连后会以相同 `frame.id` 重发 pending 请求，但桌面重连会创建全新的 `KernelProtocolClient` 实例，其内存内 `hostRequestControllers` 天然为空（且旧客户端在 `close()` 时已中止旧请求），因此无法跨连接防重复执行。对可能已提交的操作（除已在 P0 提前封堵的 `mcp.desktop.call` 外）先建立跨连接的幂等键或作业对账能力，再调整期限与重发策略。[host-request-manager.ts:333](../../src/kernel/host/host-request-manager.ts#L333)、[kernel-client/index.ts:201](../../src/main/agent/engine/kernel-client/index.ts#L201)、[kernel-client/index.ts:292](../../src/main/agent/engine/kernel-client/index.ts#L292)

### P2 · 开销与清理

- **ownership 注入非幂等。** 原转录的 710 字节命令含五份重复头，约 440 字节是重复内容。重复进入哪个阶段仍待确认。`c2392ebc` 增加了可选 `extraEnv`，如果同一路径重复处理，头会进一步增长。选定唯一可信注入点，或用独立元数据标记处理状态。把工具提供的命令文本视为不可信输入，避免按字符串前缀决定是否跳过环境约束。测试 Bash、PowerShell、引号和新 owner/extraEnv 的更新，度量实际命令字节、日志尺寸及模型 payload 后再归算收益。[process-ownership.ts:114](../../src/main/agent/engine/phi-extension/extensions/process-ownership.ts#L114)
- **循环守卫只覆盖已返回的失败。** 已确认 `callFailures` 依赖结果记录。仅在下一次工具调用时检查 in-flight 表，无法发现没有下一次调用的串行挂起；同时可能误判合法并发或人工等待。先依靠各异步边界收敛，再判断是否需要只读、限频的停滞指标。原转录不足以证明模型反复发起不返回的工具。[tool-loop-guard.ts:367](../../src/main/agent/engine/phi-extension/lib/tool-loop-guard.ts#L367)、[tool-loop-guard.ts:406](../../src/main/agent/engine/phi-extension/lib/tool-loop-guard.ts#L406)
- **长前台阈值只剩定义和 barrel 转导出。** 未找到运行态消费点。本轮无须为了启用该阈值改执行行为，可作为独立清理删除这两处。[execution-harness.ts:86](../../src/main/agent/engine/phi-extension/lib/execution-harness.ts#L86)、[phi-extension/index.ts:122](../../src/main/agent/engine/phi-extension/index.ts#L122)

## 5. 合入顺序、效率指标和回滚

| 批次 | 内容与依赖 | 合入证据 |
| --- | --- | --- |
| 0 · 基线止血 | 修复 `tests/kernel-reconnect-fast-path.test.ts:105` 等基线 lint 阻塞项，确保后续批次具备干净的校验闸门。 | `npm run lint`、`npm run typecheck` 与架构检查全部通过。 |
| 1 · 纯桌面低风险先行 | 修复 Helper 本地取消及控制面超时连接熔断；改造 Wrapper SSH 排队为保序 `Set` 并移除外层 `Promise.race` 泄漏；顺手将 `session-resolution.ts` 权限查询改为 O(1) `findPhiSessionById`；补审批最小诊断。 | 取消后的待处理计数与 listener/Promise 恢复基线；未发送取消操作执行数为零；`exec.cancel` 超时触发连接熔断；历史会话规模下权限查询保持 O(1)；诊断按审批 ID 关联且不记录正文。 |
| 2 · 发布前核心门槛 | 统一协议 `approvalId` 为桌面单一主键；落地 Kernel tracker 三态机与幂等应答/权威对账（通过 `protocolMinor` 兼容旧 Kernel）、定向补发消除回放漏窗、跨实例与停止后续送保护。同步修复可写 Desktop MCP 的 `ask` 缺口（会话隔离分类 + Broker 入口一次性票据 fail-closed 校验防 TOCTOU 与重连双写），并建立本地/SSH 权限行为对照。 | 待审批请求最终可见或有明确失败原因；每个请求只展示一个待办；新桌面连旧 Kernel 降级兼容；可写 Desktop MCP 在 `ask` 下收到有效许可后才执行且断连重发不双写；普通 SSH 工具的策略改动以对照测试证实的偏差为准。 |
| 3 · 沿用现有恢复机制 | 按 RPC 方法类别分档设期限并 `unref()` 清理定时器，拆分 run waiter 与有界早到终态缓存，保留 snapshot 和同实例快路径并对 `SESSION_BUSY` 做有限退避重试。 | 恢复故障有明确状态；有效人工审批与合法长等待 RPC 持续可用；重连后有副作用的调用没有重复；快路径没有额外的每步 RPC 或每会话轮询。 |
| 4 · 逐能力交付与清理 | 为其余 Host 能力的机器阶段定界并建立跨连接幂等/作业对账，之后再处理 ownership 唯一注入点、循环守卫观察和无用导出清理。 | 每项能力明确取消、超时和跨连接重复交付行为；每个批次可独立撤回；涉及协议语义的变更验证新旧桌面和 Kernel 的兼容行为。 |

在同一测试配置下比较升级前后，无断线、排队饱和和回放缺口分别记录。优先记录**机器处理与排队的 p50/p95、每次 run 的实际弹窗数、审批从发布到可见及从决定到确认的耗时、取消后的回收时间和待处理计数**。人工等待时间单列。零重复副作用、零关闭后派发、零无故消失的审批属于验收约束。延迟阈值在采得基线后确定，机器请求预算按类型设置。对项目内 `auto` 的性能收益按减少的实际弹窗数评估，事故中的约 40 分钟只作为历史观察值。

若测试表明受保护调用被放行、正常人工审批被期限中断，或断线后出现重复副作用，阻止相应批次合入。恢复逻辑可独立回退。若已修复的 MCP 审批链路无法安全运行，暂时停用受影响的可写工具，保留同类工具的审批要求。对尚未确认结果的运行保留其任务标识供后续对账。

## 6. 近期变更与剩余证据

- `497501df` 删除了启发式拦截和软写租约，现有 hard-target 冲突检查及循环守卫仍可见。已核对残留导出，完整保护项的等价性仍待专项核对。[write-leases.test.ts](../../tests/write-leases.test.ts)
- `35f7c7d3`、`ba10b63f`、`d47f4610` 调整能力渲染、发现和 RPC 能力激活。能力块对固定输入的排序、渲染时列表上限和真正激活的 MCP 数量是三项不同的指标。端到端提示缓存命中以及瞬时探测波动尚未测量。[`capabilities-block.ts`](../../src/main/agent/engine/phi-extension/lib/capabilities-block.ts)
- `c2392ebc` 扩展 ScientificAudit 的环境注入。`15deba6b` 修复模型注册表重载时 pi-native transport 的保留。`525659ea` 更新能力设计文档。这些变更不足以解释审批请求在事故中的实际路径。
- 还需要同一会话的模型调用与结束状态、Worker 发布、Kernel 实例和控制器 generation、桌面接收与投影的可关联记录，才能定位最后一次进展卡在哪一层。当前未访问事故远端主机。ownership 重复注入的入口也仍待确认。

## 7. 已执行验证

- 在本地运行 26 个文件的现有测试，共 218 项全部通过。其中审批、权限边界、Helper 及 Kernel 恢复 160 项，共享 SSH、浏览器审批、写租约和会话契约 43 项，Kernel 生命周期协议、断连宽限及 Desktop MCP 桥接 15 项。测试覆盖当前基线。第 4 节新增边界仍需作为实现阶段的回归用例。
- `npm run typecheck` 通过。架构及主进程、执行引擎边界检查通过。仓库基线 `npm run lint` 仍失败，`tests/kernel-reconnect-fast-path.test.ts:105` 缺少返回类型，且 1495 条警告超过当前阈值 1434。
- 依赖公告查询未取得结果。配置的注册表返回 404，改用公共 npm 注册表仍遇到本机证书校验错误。依赖漏洞状态未核验。

## 8. 增补：静默审批往返与流式放大（2026-12-08 复核）

本节基于同一事故会话的远端 Kernel 记录（`runs.jsonl`、`journal.jsonl`）和桌面记录复核，修正第 2 节和第 6 节的候选故障点。卡点在 Worker 执行工具前的审批等待，模型、SSH 通道和 Kernel 进程都未失效。

### 8.1 复核事实

| 时间（UTC） | 来源 | 事实 |
| --- | --- | --- |
| 02:57:36 | 远端 journal | 模型开始生成 `write trace.md`。57.9 秒生成完毕，输出 11463 token，`content` 30753 字符，`stopReason: toolUse` |
| 02:58 起 | 远端 journal | `write` 未进入执行，`tool_execution_start` 直到 07:10:19 才写入。会话权限为 `auto`，桌面没有审批记录，因为 `auto` 路径本来就不记录 |
| 桌面界面 | 截图 | 显示 "Thought for 4m39s"，而模型实际用时 58 秒，桌面处理事件落后约 4 分钟 |
| 07:10:19 | 远端 `runs.jsonl` | 用户停止已生效，run 为 `cancelled`，工具结果为 "Tool was not executed because the run was aborted" |
| 07:10 之后 | 桌面 manifest | 仍为 `running`，最后更新在 02:57:40。`messages.jsonl` 没有取消事件 |
| 07:32:34 → 07:38:40 | 远端 journal | 用户"继续"，模型重试同一写入。远端报 `model connection lost`（流空闲超时）后 run 结束，此时桌面仍在逐步显示 write 参数 |
| 检查时 | 本机与远端 | SSH 主连接存活，两端 socket 收发队列都为 0 |

以前的 bash 审批没有出问题，是因为 bash 参数只有 1–2KB。两次故障都发生在流式生成大体积工具参数时。

### 8.2 问题一：机器判定被做成了跨端往返

Worker 对每个工具调用都无条件调用 `host.requestToolApproval`，发出 `toolApproval` 事件后挂一个没有期限的 Promise，只靠桌面答复或会话取消才能结算。[tool-approval.ts:13](../../src/main/agent/engine/phi-extension/extensions/tool-approval.ts#L13)、[tool-support.ts:20](../../src/main/agent/engine/in-process/tool-support.ts#L20)

桌面收到后，只要权限模式不是 `ask`、调用也没有越出项目，就立即返回放行，不弹窗也不记账。[tool-approval.ts:636](../../src/main/agent/tool-approval.ts#L636)、[runtime-tool-approval.ts:36](../../src/main/agent/runtime/runtime-tool-approval.ts#L36)

这次判定只用到静态策略和调用参数，不需要用户参与，但每个调用仍要承担这些成本：

- 两次跨 SSH 的帧，并在桌面主线程排在全部流式事件之后；
- 每次调用都在 `shouldGate()` 里同步扫一遍 manifest，见第 4 节 P1；
- 审批主键和归属映射；
- 至少六处静默丢弃点：[routed-host-registry.ts:72](../../src/main/agent/engine/routed-host-registry.ts#L72)、[routed-host-registry.ts:99](../../src/main/agent/engine/routed-host-registry.ts#L99)、[kernel-session-factory.ts:858](../../src/main/agent/engine/kernel-session-factory.ts#L858)、[session-routing-engine.ts:593](../../src/main/agent/engine/session-routing-engine.ts#L593)、[session-routing-engine.ts:598](../../src/main/agent/engine/session-routing-engine.ts#L598)、[kernel-routed-session-driver.ts:334](../../src/main/agent/engine/kernel-routed-session-driver.ts#L334)。

任何一环失败，Worker 就会永久等待，而且不留痕迹，用户也看不到任何可操作的界面。

**原则**：审批就是用户决策。是否需要用户决策是一个纯函数，应在执行点同步算出。跨端请求只承载真正需要用户决策的调用；这类请求一旦发出，就必须有可见的弹窗。

### 8.3 问题二：流式事件随参数长度平方放大

每个 `*_delta` 事件同时携带 `message` 和 `assistantMessageEvent.partial` 两份完整的部分消息。流式过程中，工具调用块里的参数还会以 `partialJson` 和 `arguments` 两种形式各存一份。[events.ts:61](../../src/main/agent/engine/events.ts#L61)

跨端字节数约为 Σ（已生成长度 × 4），随参数长度平方增长。按本例 30KB 参数、约 1 万个 delta 估算，要传约 700MB。后果有三：

- 桌面落后数分钟；
- 审批、控制和终态帧排在积压的流式事件之后；
- 模型网关流同样经过桌面主进程，被拖到空闲超时，即 07:38:40 的 `model connection lost`。

### 8.4 问题三：远端已结束，桌面不收敛

`prompt()` 只靠 `run.completed` 事件结算 `waitForRun`。`abort()` 成功后会读取快照，但不会用它结算本地等待，`settleRunFromSnapshot` 只在重连时调用。所以远端已经 `cancelled`、连接也正常时，桌面仍可能永远显示运行中。第 4 节的"内核运行和恢复的终态收敛"只覆盖关闭、控制器被替换和重连耗尽，没有覆盖这种情形。[kernel-routed-session-driver.ts:77](../../src/main/agent/engine/kernel-routed-session-driver.ts#L77)、[kernel-routed-session-driver.ts:347](../../src/main/agent/engine/kernel-routed-session-driver.ts#L347)、[kernel-session-factory.ts:822](../../src/main/agent/engine/kernel-session-factory.ts#L822)

### 8.5 根本方案

#### A. 在执行点做策略判定，取代静默往返

1. **共享纯函数。** 新建 `src/shared/tool-policy/`，导出 `decideToolPolicy(snapshot, call)`，返回 `allow`、`deny(reason)` 或 `ask(kind)` 三者之一。把现有判定逻辑迁进来，桌面不再保留第二份：`classifyLocal`、`RISKY_TOOLS`、计划模式放行、`xd://` 传输识别、项目外判断与授权。本地会话和 SSH 会话用同一个函数，同样的输入得到同样的结论。
2. **策略快照。** `ToolPolicySnapshot` 包含 `version`（单调递增）、`permissionMode`、规范化的 `projectRoot`、工具分类目录（原生工具、脚本工具，以及 Desktop MCP 声明的 `approval` 分类，后者顺带关闭第 4 节的 MCP `ask` 缺口）和项目外授权。桌面在会话创建或打开时下发快照，项目权限一变更就推送新版本。新增协议方法 `session.policy.set`，通过 `greeting.protocol.minor` 协商；Kernel 拒绝旧版本覆盖新版本。
3. **Worker 同步判定。** `tool_call` 钩子直接读取当前会话的快照：
   - `allow`：同步返回，不发事件，不创建 Promise；
   - `deny`：阻断调用并写入时间线；
   - `ask`：才发出 `approval.requested`，携带 `approvalId`、`sessionId`、`runId`、`toolCallId`、`policyVersion` 和判定原因。
4. **`ask` 必定弹窗。** 桌面收到 `approval.requested` 就表示必须由用户决定。桌面不再重新判定，也没有自动放行分支。请求进入会话内审批卡或全局审批对话框，侧栏显示 `needs_approval`。暂时没有窗口时请求保持待办，不得静默丢弃。人工审批仍不设超时，符合路线图要求；送达可靠性按第 4 节 P0 处理，但从此只覆盖 `ask` 请求。
5. **实时切换由 Kernel 结算。** Kernel 收到新快照后，重新判定该会话所有待处理的 `ask`：变成 `allow` 的由 Kernel 直接结算，并发出取消事件撤下弹窗；后续调用按新版本判定。只有 Kernel 一方结算待办，桌面和 Kernel 不会竞争。
6. **默认不放行。** 快照缺失、版本无法识别或工具分类未知时一律判为 `ask`，不得放行。对方是旧 Kernel 时，桌面保留现有往返作为降级路径，标记为待删除，等最低 Kernel 版本提升后移除。
7. **一并删除。** 放行路径上的桌面 `resolveRuntimeToolApproval` 调用、`shouldGate()` 热路径扫盘，以及静默审批的 `approvalOwners` 记录。上面列的六处静默丢弃点不再影响放行路径。保留的隔离：Desktop MCP broker 的一次性票据校验、浏览器高风险确认、能力安装审批、计划步骤能力守卫和子代理限制，各自继续独立生效；子代理继承父会话快照，叠加自身限制。
8. **安全性。** 工具本来就在 Kernel 中执行。在执行点判定，消除了"桌面判定之后、远端执行之前"的检查与使用间隔（TOCTOU），比跨端判定更严格。用户决策仍然只在桌面发生。

#### B. 流式事件只传增量

- 跨 Kernel 边界的 `*_delta` 只传 `{ contentIndex, delta }`。工具调用的增量再带上 `toolCallId`，不再附带 `message` 和 `partial`。
- `*_start` 和 `*_end` 只携带块的元数据。`message_end` 携带一次完整的最终消息，作为权威结果。
- 桌面投影层为每条消息维护一个累加器来重建 partial，渲染进程更新按帧合并，不超过 10Hz。
- 大体积工具参数在界面上只显示头部和已接收字节数。
- 通过协议 minor 版本协商，旧的对端继续使用原有格式。

跨端字节数由 O(n²) 降为 O(n)，本例从约 700MB 降到约 100KB。

#### C. 按远端终态收敛

`abort()` 成功后，以及任何一次读取 `session.snapshot` 后，都要调用 `settleRunFromSnapshot`。远端 `lastRun` 已到终态时，立即结算本地 `waitForRun`。这一项与第 4 节"内核运行和恢复的终态收敛"一起实现。

### 8.6 验收

- **静默往返归零。** `auto` 模式下项目内的 `write`、`edit`、`bash`：跨端审批帧数为 0，桌面审批处理器调用次数为 0，从 `toolcall_end` 到 `tool_execution_start` 不经过任何跨端等待。`full` 模式同理。
- **`ask` 必弹窗。** 每个需要决策的调用恰好产生 1 个 `approval.requested`，弹窗数等于请求数。代码中不存在把 `ask` 请求自动答复为 `approved` 的分支，由测试断言。没有窗口时侧栏显示 `needs_approval`，打开会话后仍可处理。
- **实时生效。** 切到 `auto` 后，待处理请求由 Kernel 结算，弹窗撤下，工具恰好执行一次。切到 `ask` 后，下一次调用弹窗。旧版本快照被拒绝。
- **默认不放行。** 无快照、未知工具分类、协议版本过低时判为 `ask`。旧 Kernel 的降级路径行为与现状一致。
- **覆盖不回退。** 项目外操作、可写 Desktop MCP、浏览器高风险操作、能力安装在各模式下的 `ask` 或 `deny` 行为与现有规则一致。`deny` 写入时间线并把 run 标为失败。
- **判定一致。** `decideToolPolicy` 用表驱动测试覆盖本地与 SSH、各权限模式、各工具分类，两条路径的结论逐项相同。
- **流式线性。** 生成 30KB `write` 参数时，跨端字节数不超过参数字节数 × 3 加固定开销。桌面显示与模型生成同步，没有分钟级积压，模型流不再因桌面积压而空闲超时。按本事故复现（SSH 会话写入 30KB）能一次完成。
- **终态收敛。** 远端到达终态后，桌面在下一次事件或快照时结束本地运行。停止成功后本地运行必定结束，界面不再停留在 In progress。

### 8.7 对合入顺序的调整

- **批次 1** 增加 B 和 C。B 是这次卡死最直接的触发点，改动只在协议投影层，可以独立撤回。
- **批次 2** 用 A 取代"桌面判定后静默应答"，并与第 4 节 P0 审批交付合并。交付、回放和归属的整改范围随之缩小到只覆盖 `ask` 请求。可写 Desktop MCP 的 `ask` 缺口改由快照里的工具分类目录关闭，Broker 入口的票据校验保留。
- **删除时机**：旧往返路径在最低 Kernel 版本提升后，作为独立变更删除。

## 9. 落地与验收记录（2026-12-08）

### 9.1 已完成整改项

| 范围 | 落地内容 | 关键文件 / 提交 |
| --- | --- | --- |
| 批次 1 · 纯桌面低风险 | Helper 两阶段 `exec.cancel` + 控制面超时连接熔断；共享 SSH 队列改为保序 `Set` 并移除外层 `Promise.race` 泄漏；`session-resolution.ts` 权限查询改为 O(1) `findPhiSessionById`。 | `faf260dd`、`2a90857a` |
| 批次 2 · 审批与 MCP 门槛 | 协议 `approvalId` 统一为桌面单一主键；Kernel tracker 三态机与同决定幂等/冲突拒绝；定向补发消除回放漏窗；跨 `kernelInstanceId` 与停止后防重放；可写 Desktop MCP 会话隔离分类 + Broker 入口一次性票据 fail-closed 校验；本地/SSH 权限行为对照测试。 | `203530ba` |
| 批次 3 & §8.5 C · 恢复与终态收敛 | 按 RPC 类别分档设期限并 `unref()` 清理；拆分活跃 `waiters` 与有界早到终态缓存；`SESSION_BUSY` 有限退避重试；`abort()` / `refreshState()`、`hasActiveAsyncWork()` 与重连快照统一调用 `settleRunFromSnapshot`（配合请求前 `maxWaiterSeq` 防误杀并发新 run）收敛远端终态。 | `203530ba` + 本轮收口 |
| 批次 4 · Ownership、取消与 P1 Host 幂等/对账 | Bash/PowerShell/Python/JS ownership 注入改为基于 WeakMap 的不可信文本幂等实现并清理无用 `LONG_FOREGROUND_TOOL_THRESHOLD_MS` 导出；补齐 `skills`/`wrappers`/`missing-tool`/远端 Notebook 的 `AbortSignal` 透传；新增跨 `KernelProtocolClient` 重连存活的有界 `HostRequestLedger` 与 `WrapperJobSubmissionLedger`，为 `skills.run`/`skills.scriptTool`、`notebookTool.execute`、`wrapperJob.start` 补齐跨连接幂等/作业对账与纯机器阶段超时（严格保留人工确认/环境构建无硬超时）；拆分 `hostRequestTimeoutMs`（仅作未声明能力缺省兜底，不覆盖能力声明 `timeoutMs`）与 `@internal hostRequestTimeoutOverrideMs`（测试硬覆盖）并校验非法超时入参。 | `ba05edd7`、`b3232f28`、`e15fb39c`、`5b090296` + 本轮收口 |
| Wave 1（§8.5 B）· 流式线性化 | Protocol minor 4：跨端 `*_delta` 增量编码（先压缩再 `toJsonSafe`）、`StreamingMessageAccumulator`、桌面合并器与渲染层 `<= 10Hz` 批处理、大体积参数头预览与字节计数；对旧版 `minor <= 3` 桌面/Kernel 保持双向兼容。 | `66cce51b`、`70e314bd` |
| Wave 2（§8.5 A）· 执行点同步策略判定 | Protocol minor 5：新增纯函数引擎 `src/shared/tool-policy/`（含符号链接防逃逸与 Windows 路径规范化）；下发单调版本 `ToolPolicySnapshot` 及 `session.policy.set` 实时推送；Worker 执行点同步放行 `allow`（零跨端往返），仅 `ask` 发往桌面必弹窗，Kernel 侧串行结算实时策略切换并撤下弹窗；补齐直接同步 `deny` 与实时策略 `ask -> deny` 迁移的单写者 `approval_denied` 时间线记账（脱敏、防重放、子代理隔离、用户 Stop 优先）及主运行 `run_failed` 收敛；旧版 `minor < 5` 自动走降级路径。 | `08c3c299`、`70e314bd` + 本轮收口 |

### 9.2 验证结果与关键指标

- **单元与契约回归（30 个测试文件）**：覆盖审批三态机、回放缺口、Desktop MCP 票据校验、本地/SSH 对照、Helper/SSH 排队、Ownership 幂等、Wave 1/2 全部边界、`HostRequestLedger` 跨连接重放、`wrapperJob.start` 握手超时/提交后对账、`hasActiveAsyncWork()` 快照终态收敛、`hostRequestTimeoutMs` 缺省兜底优先级，以及 [tool-policy-deny-lifecycle.test.ts](../../tests/tool-policy-deny-lifecycle.test.ts) 执行点 `deny` 记账与失败收敛。
- **真实子进程集成测试（6 个套件）**：`71 passed, 0 failed`（`app-kernel-desktop-services`、`child-approval-abort-integration`、`engine-kernel-acceptance`、`engine-kernel-routing-contract`、`engine-rpc-desktop-mcp`、`engine-rpc-desktop-mcp-degraded`）。
- **§5 / §8.6 端到端基准（[liveness-and-streaming-acceptance.test.ts](../../tests/liveness-and-streaming-acceptance.test.ts)）**：
  - 30KB `write` 真实 O(n²) 膨胀输入（10.9 MB → 60KB 43.7 MB，`3.99x`）经协议压缩后跨端 NDJSON 字节为 `191 KB → 382 KB`（`1.999x` 严格线性，约 114 倍压缩）；
  - `auto`/`full` 模式下项目内写入跨端审批帧数 = `0`，桌面审批处理器调用次数 = `0`；
  - `ask` 模式 1:1 弹窗，`ask -> auto` 实时切换在 Kernel 结算并撤下卡片，工具恰好执行 1 次，最终 Kernel/桌面 pending 均归零。
- **静态与架构闸门**：双端与脚本 `tsc --noEmit`（`tsconfig.node.json` / `tsconfig.web.json` / `tsconfig.scripts.json`）零错误；全部 8 项架构与内容边界检查（frontend/main/engine/resources/asar-unpack/plugins/skills/agents）通过；全仓 ESLint 告警由 1537 压降至 **1406**（低于 `--max-warnings 1434` 阈值 28 条，0 错误、全仓 0 `prettier/prettier`、全仓 0 `react-hooks/exhaustive-deps`、未新增任何 `eslint-disable`）。

### 9.3 明确延后与未覆盖项

- **旧 Kernel（`protocol.minor < 5`）降级往返路径**：按 §8.7 约定保留，待最低支持 Kernel 版本提升后作为独立变更删除。
- **循环守卫只读停滞指标（§4 P2）**：按原方案先依托现有异步边界收敛，后续视真实运行观测决定是否引入。
- **环境外部项**：真实远端 SSH 主机的 30KB 写入实机演练，以及依赖安全公告查询（受内网注册表/证书环境限制）。
