# 运行存活性与审批链路审计与整改计划

- 更新日期：2026-12-09
- 当前基线：`99609336`（`main`）+ 本次工作区整改（批次 A P0 #1–#6 与批次 B P1 #7–#12、P2 #13–#16 全部完成并通过独立对抗审查）
- 范围：桌面会话经 Kernel 运行本地与 SSH 工具的审批、取消、重连、流式传输、Helper RPC、Host 能力及 Wrapper 队列；范围与 [内部 beta 路线图](../roadmap/internal-beta-implementation.md#p0-approval-state) 保持一致（项目权限实时生效、后台审批可见、停止仅影响目标会话、人工审批不设超时）。

## 1. 背景结论与设计约束

### 1.1 事故根因结论（已由远端 `runs.jsonl` / `journal.jsonl` 与桌面记录证实）

原卡死事故发生在 SSH 会话执行大体积（30KB、`11463` token）`write trace.md` 期间，模型、SSH 主连接与 Kernel 进程均存活，实际卡点由三项缺陷叠加造成：

1. **流式事件平方放大**：旧协议在去程（Desktop `ModelGateway` → SSH 反向隧道 → Remote Kernel `streamPiNative`）与回程（Remote Kernel → Desktop）的每个 `*_delta` 上均重复携带整份 `message` / `partial`，30KB 参数产生约 700MB 跨端流量，导致桌面处理滞后并触发 `BoundedGatewayStream` 64 MiB 队列强杀。
2. **机器放行被做成跨端往返**：旧路径对 `auto` 模式下无需弹窗的调用仍经 SSH 走完整审批往返，且存在热路径同步扫盘与多处静默丢弃点，任一环掉帧即导致 Worker 永久等待。
3. **远端终态未收敛到桌面**：`abort()` 或远端已终态后，桌面未统一通过 `session.snapshot` / `run.completed` 收敛本地 `waitForRun`，界面长期滞留在运行中。

### 1.2 长期设计约束

| 阶段 | 成功条件 | 失败或退出语义 |
| --- | --- | --- |
| 排队、机器请求交付、控制器重连与状态对账 | 收到与当前请求及归属匹配的结果，或由快照确认状态 | 分阶段设超时与取消；发出前可明确取消，发出后缺少证据时标明“结果未确认”。 |
| 人工审批（`ask`） | 用户决定，且与会话、运行及工具调用匹配 | 保持等待并可见，不设超时。仅由用户停止、运行取消、实时策略放行或控制器恢复失败结算。 |
| 策略判定与流式传输 | 执行点同步纯函数判定；双向跨端仅传增量与元数据 | 默认 fail-closed（缺快照、版本不明或非白名单未知工具一律 `ask`）；权威 `message_end` 必须能覆盖修复断连缺口。 |
| 有副作用的执行 | 最终结果可证实，或拿到可追踪作业标识 | 使用对应取消协议或按 `hostInstanceId` + 幂等键对账；禁止仅凭回执超时盲目重发副作用操作。 |

## 2. 已落地能力与完整整改基线

### 2.1 前期基线能力（`faf260dd..99609336`）

| 领域 | 已落地能力（经源码核实生效） | 提交 |
| --- | --- | --- |
| Helper RPC 与共享 SSH 队列 | Helper 发送前检查取消、两阶段 `exec.cancel` 超时触发连接级 `fail()` 熔断、忽略迟到响应；共享 SSH 等待队列改为保序 `Set`、移除外层 `Promise.race` 泄漏、杜绝关闭后派发；`session-resolution.ts` 权限查询改为 O(1) `findPhiSessionById`。 | `faf260dd`、`2a90857a` |
| 审批三态机、回放与防重放 | 协议 `approvalId` 统一为桌面单一主键；`KernelApprovalTracker` 落地 `pending -> delivering -> answered/cancelled` 三态机、同决定幂等与冲突拒绝；`enableLiveEventsAfterReplay` 按实时 `this.approvals` 定向补发且不污染全局缓冲；跨 `kernelInstanceId` 与用户 Stop 后防重放；无窗口时保留待办并在窗口恢复后重推。 | `203530ba` |
| Desktop MCP 票据隔离 | `DesktopMcpApprovalGate` 校验 `kernelSessionId + bindingId + toolCallId + toolName + signature + inputDigest` 一次性票据，跨会话隔离同名工具，并通过 `(bindingId, toolCallId)` 阻断断连重发双写。 | `203530ba` |
| 执行点策略与回程流式线性化 | 纯函数引擎 `src/shared/tool-policy/`（含符号链接防逃逸、Windows 路径规范化、`plan` 模式与 `xd://` 规则）；Protocol minor 4 回程 `*_delta` 增量编码 + 24ms 合并器 + 渲染层 100ms（≤ 10Hz）批处理 + 大参数 512 字符预览；`minor <= 3` 双向兼容。 | `66cce51b`、`08c3c299`、`70e314bd`、`daa69f7b` |
| Kernel RPC 分档超时与基础清理 | `KernelProtocolClient.sendRequest` 预检查取消、分档超时并 `unref()`；`KernelExecutionHost` 拆分 `waiters` 与有界 `earlyCompletions`（256）；`settleRunFromSnapshot` + `maxWaiterSeq` 防误杀；`hostRequestTimeoutMs` 与 `@internal hostRequestTimeoutOverrideMs` 分离；ESLint 告警压降至阈值内。 | `203530ba`、`88c4110b`、`e15fb39c`..`99609336` |

### 2.2 本次批次 A（P0 #1–#6）与批次 B（P1 #7–#12、P2 #13–#16）整改清零记录

全部 16 项已按“并行实现 → 独立对抗审查 → 返工清零 → 全量集成验收”闭环落地：

| 编号 | 级别 | 整改项 | 关键实现与落地位置 |
| --- | --- | --- | --- |
| #1 | P0 | SSH 模型网关去程 O(n) 压缩与防 64 MiB 强杀 | 新增 [pi-native-compact-wire.ts](../../src/main/agent/engine/in-process/pi-native-compact-wire.ts)，通过请求/响应头 `x-phi-stream-wire: compact-v1` 协商向后兼容压缩流；[model-gateway.ts](../../src/main/agent/engine/in-process/model-gateway.ts) 剥离 mid-stream `partial`；[model-gateway-stream.ts](../../src/main/agent/engine/in-process/model-gateway-stream.ts) 支持背压期同 `(type, contentIndex)` 增量无损合并且忽略空 `""` delta；[cursor-stream-reconnect.ts](../../src/main/agent/engine/in-process/cursor-stream-reconnect.ts) 与 [native-wire-stream.ts](../../src/main/agent/engine/in-process/native-wire-stream.ts) 在远端以 O(1) 单实例 `partial` 重建（含 `kStreamingPartialJson` 与非事件块如 `redactedThinking` 的防稀疏数组填充）。 |
| #2 | P0 | `decideToolPolicy` 默认 Fail-Closed 与 OMP 内建写工具补齐 | [decide.ts](../../src/shared/tool-policy/decide.ts) 建立显式核验只读白名单 `VERIFIED_READ_ONLY_BUILTIN_TOOLS`，将 `ast_edit` / `memory_edit` / `manage_skill` / `rewind` / `notebook` / `new_context` / `retain` / `security_scan` / `task` 纳入 `RISKY_TOOLS`，所有未显式声明为 `'read'` 的未知工具在 `ask` 下默认 fail-closed；[session-creation.ts](../../src/main/agent/engine/in-process/session-creation.ts) / [tool-registry.ts](../../src/main/agent/engine/in-process/tool-registry.ts) / [tool-approval.ts](../../src/main/agent/tool-approval.ts) 补齐 Phi 只读扩展与 legacy `minor < 5` 分类；[project-boundary.ts](../../src/main/agent/engine/phi-extension/lib/project-boundary.ts) 与 [outside-project.ts](../../src/shared/tool-policy/outside-project.ts) 补齐 `find` 边界校验。 |
| #3 | P0 | 同实例重连严格先结算延迟 `approval.respond` 再推 `session.policy.set` | [kernel-session-reopen.ts](../../src/main/agent/engine/kernel-session-reopen.ts) 在同实例重连回退 `reopenSessionFull` 时不再抢先携带 `policySnapshot`，并先执行 `reconcileReconnectedApprovals`；[kernel-session-policy.ts](../../src/main/agent/engine/kernel-session-policy.ts) 在 `pushPolicySnapshotWithRetry` 每次发送/重试前通过 `beforeSend` 钩子再排空新到的 Deny，并将底层 socket 错误判为 transient；[routed-host-registry.ts](../../src/main/agent/engine/routed-host-registry.ts) 跟踪并等待 `inFlightPromise` / `reconcilingPromise`。 |
| #4 | P0 | 冷接入 / 重开运行中会话零丢失待审批投递 | [protocol/index.ts](../../src/kernel/protocol/index.ts) 新增 `replayPendingApprovalsForSession`，由 [worker/index.ts](../../src/kernel/worker/index.ts) 在 `session.open` 完成后定向补发；[routed-host-registry.ts](../../src/main/agent/engine/routed-host-registry.ts) 与 [session-routing-engine.ts](../../src/main/agent/engine/session-routing-engine.ts) 增加按 `approvalId` 去重的早到缓冲 `bufferedApprovals`（带 owner 校验防跨会话窃取）、拆分 `retiredApprovals`（避免 `retireSession` / `host_interrupted` / 瞬时失败污染全局 `cancelledApprovals`/`settledApprovals`）；[kernel-session-support.ts](../../src/main/agent/engine/kernel-session-support.ts) 确保 `earlyEvents` 128 帧上限永不丢弃审批生命周期帧。 |
| #5 | P0 | `REPLAY_GAP` 后 `message_end` 权威对账修复 UI 与落盘 thinking | 新增 [assistantMessageReconciliation.ts](../../src/renderer/src/features/chat/lib/assistantMessageReconciliation.ts) 接入 [agentEventReducer.ts](../../src/renderer/src/lib/agentEventReducer.ts)，两阶段匹配（精确 `contentIndex` + 顺序回退）覆盖修复截断/丢失的 `text` 与 `thinking` 块且保持 ID 稳定无重复；[assistant-message-event-persistence.ts](../../src/main/agent/session/assistant-message-event-persistence.ts) 同样采用两阶段匹配并优先落盘权威 `part.thinking`（仅缺省时回退 `run.thinkingBlocks`）。 |
| #6 | P0 | 远端 Kernel 启动 `modelAccess.configure` 超时与定时器清理 | [remote/launcher.ts](../../src/main/agent/engine/kernel-client/remote/launcher.ts) 引入基于单调时钟 `performance.now()` 的 `createStartupBudget`，统一覆盖 `hello`、`attachStatus`、`options.modelAccess()` 与 `modelAccess.configure`（含 `AbortSignal` 透传与预取消防 `unhandledRejection`）；[local.ts](../../src/main/agent/engine/kernel-client/local.ts) 在 `finally` 清理并 `unref()` 启动定时器。 |
| #7 | P1 | `session.policy.set` 推送屏障、脏状态自愈与项目外授权有序化 | [kernel-routed-session-driver.ts](../../src/main/agent/engine/kernel-routed-session-driver.ts) 串行合并策略推送、维护 `policyDirty`、超时/瞬断触发 `reconnectOnWedged`，并在 `prompt()`/`followUp()`/`respondToolApproval()` 前等待 `flushPendingPolicySync()`；[projects-ipc.ts](../../src/main/ipc/projects-ipc.ts)、[sessions-ipc.ts](../../src/main/ipc/sessions-ipc.ts)、[outside-project-session-grants.ts](../../src/main/agent/outside-project-session-grants.ts)、[tool-ipc.ts](../../src/main/ipc/tool-ipc.ts) 按目标 `sessionId` 精准等待授权同步，避免跨会话队头阻塞。 |
| #8 | P1 | Desktop MCP Broker 与策略快照统一权限解析源 | [session-policy-snapshot.ts](../../src/main/agent/session/session-policy-snapshot.ts) 导出 `resolveExplicitLivePermissionMode` / `resolveLivePermissionMode`（含项目级 `permissionMode` 回退）；[app-kernel-desktop-services.ts](../../src/main/agent/app-kernel-desktop-services.ts) 统一复用，消除 SSH 继承项目 `auto` 时的误拒。 |
| #9 | P1 | `eval`（Python/JS）项目边界与受保护目录校验 | 新增线性时间词法扫描器 [eval-boundary.ts](../../src/main/agent/engine/phi-extension/lib/eval-boundary.ts) 接入 [project-boundary.ts](../../src/main/agent/engine/phi-extension/lib/project-boundary.ts)，覆盖 `input.cwd`、Python 原始字符串/Windows 路径、f-string/JS 模板字面量插值、JS 正则防错位、裸 `~` 与 `~\\`、托管运行目录/共享参考库写防护，并将绝对 POSIX 路径限制在 OS 根与已知工作根以规避 HDF5/API 误报；文档化了 `bash`/`eval` 静态词法边界。 |
| #10 | P1 | Host 能力断连策略、`AbortSignal` 透传、Ledger 对账与通知去重 | [host-capabilities.ts](../../src/shared/kernel-protocol/host-capabilities.ts) 将 `environments.build`/`bindSession` 改为 `fail-if-dispatched`，新增 `resume-same-host` 配合 [methods.ts](../../src/shared/kernel-protocol/methods.ts) `hostInstanceId` 与 [host-request-manager.ts](../../src/kernel/host/host-request-manager.ts) 使 `wrapperJob.start`/`skills.run`/`skills.scriptTool`/`notebookTool.execute` 同宿主重连可达 Ledger 对账而跨重启 fail-closed；[skill-tools.ts](../../src/main/agent/content/skill-tools.ts) 基于 `toolCallId` 派生稳定有界 `requestId`；[run-host.ts](../../src/main/agent/agents/run-host.ts) 按 `(method, frameId)` 对 11 个 `agentRun.*` 通知做有界 LRU 去重；补齐 `browser.execute`/`libraryTool.execute`/`memory.learn`/`environments.bindSession` 的 `AbortSignal` 透传（[browser-tool-host.ts](../../src/main/agent/browser/browser-tool-host.ts)、[library-tools.ts](../../src/main/agent/library/library-tools.ts)、[environment-gate.ts](../../src/main/agent/content/environment-gate.ts)、[desktop-services-broker.ts](../../src/main/agent/engine/kernel-host/desktop-services-broker.ts)、[index.ts](../../src/main/index.ts)）。 |
| #11 | P1 | 活连接/半假死终态全链路收敛 | [kernel-routed-session-driver.ts](../../src/main/agent/engine/kernel-routed-session-driver.ts) `session.abort` 超时触发 `reconnectOnWedged`；[worker/index.ts](../../src/kernel/worker/index.ts) + [prompt-handlers.ts](../../src/kernel/worker/prompt-handlers.ts) + [protocol/index.ts](../../src/kernel/protocol/index.ts) 落地 `convergeAbortedRun`（有界 5s 等待 + `childAbort` 异常兜底 + 超时调用 `forceCompleteRun` 发出 `run.completed(cancelled)` 清除 `KernelProtocolCore.activeRuns` 防止永久 `SESSION_BUSY`）；`sendEncoded` 传输写异常时显式关闭并卸载破损连接。 |
| #12 | P1 | `process-ownership` 执行层注入与无状态内容幂等头 | [process-ownership.ts](../../src/main/agent/engine/phi-extension/extensions/process-ownership.ts) + [process-ownership-headers.ts](../../src/main/agent/engine/phi-extension/lib/process-ownership-headers.ts) 在 [session-creation.ts](../../src/main/agent/engine/in-process/session-creation.ts) 与 [subagents.ts](../../src/main/agent/engine/in-process/subagents.ts) 改为通过 `installProcessOwnershipToolWrapper` 包装 `bash`/`powershell`/`eval` 的底层 `execute`（仅传副本，零污染 OMP assistant 历史 `toolCall.arguments`），同时为直接调用的 rewrite 辅助提供无状态、防伪造、支持 `structuredClone` 与多轮历史回放及 Python docstring 同行 `from __future__` 的幂等头剥离。 |
| #13 | P2 | 生产硬拒绝统一上报与 `fromPendingApproval` 断连不漏记 | [extensions/project-boundary.ts](../../src/main/agent/engine/phi-extension/extensions/project-boundary.ts) 与 [extensions/remote-url-guard.ts](../../src/main/agent/engine/phi-extension/extensions/remote-url-guard.ts) 统一接入 `notifyToolPolicyDenied`；[session-event-persistence.ts](../../src/main/agent/session/session-event-persistence.ts) 与 [session-runner-registry.ts](../../src/main/agent/session/session-runner-registry.ts) 引入有界 `claimApprovalDeniedPersistence` 确保断连期间 `ask -> deny` 恰写入 1 条 `approval_denied` 且不重复。 |
| #14 | P2 | `remote-job.ts` 启动期全阶段取消透传 | [remote-job.ts](../../src/main/agent/wrappers/composition/remote-job.ts)、[shared-assets-remote.ts](../../src/main/agent/wrappers/composition/shared-assets-remote.ts)、[remote-input-check.ts](../../src/main/agent/wrappers/remote-input-check.ts) 将 `control.signal` 透传至 `connect`、`runPreflight`、输入探测、共享资产探测与 `observeRemoteLaunch`。 |
| #15 | P2 | `SESSION_BUSY` 重试、`session.compact` 超时与 `toolcall_end` 瘦身 | [kernel-session-support.ts](../../src/main/agent/engine/kernel-session-support.ts) 将 `SESSION_BUSY` 重试窗放宽至 `[50, 100, 200, 400, 800]`（1550ms）、为 `session.compact` 设立独立 `compactMs: 300_000`；[streaming-wire-encoder.ts](../../src/shared/kernel-protocol/streaming-wire-encoder.ts) 在 `toolcall_end` 剥离冗余 `partialJson`。 |
| #16 | P2 | 双向真实 token 粒度与 `REPLAY_GAP` 端到端基准升级 | [liveness-and-streaming-acceptance.test.ts](../../tests/liveness-and-streaming-acceptance.test.ts) 新增 Test 5（10,778 / 21,544 3B delta、`replayCapacity: 1024`、1,268 帧断连 `REPLAY_GAP` 后 UI 与落盘 `messages.jsonl` thinking 全量恢复）与 Test 6（含 `ModelGateway` `compact-v1` 去程的双向 O(n) 基准：去程 `1.997x`、回程 `1.998x`，慢消费者 21,068 帧合并为 6 帧 192KB 不触发 64 MiB 强杀）。 |

## 3. 验证基线与验收证据（2026-12-09）

- **独立对抗审查闭环**：批次 A 与批次 B 均经 2 路独立只读对抗审查，分别捕获并返工清零 15 项（含 3 项 P0：`redactedThinking` 稀疏数组崩溃、`reopenSessionFull` 抢跑 `policySnapshot`、`host_interrupted` 污染 `cancelledApprovals`）与 16 项（含 6 项 P1：`session.abort` 超时 `KernelProtocolCore.activeRuns` 永久 `SESSION_BUSY`、`flushPendingPolicySync` 脏标记被旧结果误清、`eval-boundary` 原始字符串/f-string/裸 `~`/托管目录写绕过）。
- **类型与架构闸门**：
  - `tsconfig.node.json` / `tsconfig.web.json` / `tsconfig.scripts.json` `tsc --noEmit --composite false`：**0 错误**。
  - 全部 8 项架构与内容边界检查（`check-frontend-boundaries`、`check-main-boundaries`、`check-engine-boundary`、`check-resources`、`check-asar-unpack`、`check-plugins`、`check-skills`、`check-agents`）：**全部通过**（`src/main/index.ts` `3984/3985` 行，非冻结 `src/main/` 文件均 `<= 1000` 行）。
  - 全仓 ESLint（`npx eslint . --max-warnings 1434`）：**0 错误、`1406` 告警**（与整改前基线完全持平，0 新增告警、0 新增 `eslint-disable`）。
- **集成与验收测试套件**：25 个核心集成、验收与新增回归套件（含全部 6 个真实子进程 Kernel 集成套件、`tests/pi-native-compact-wire.test.ts`、`tests/batch-a2-policy-reconnect-cold-attach.test.ts`、`tests/batch-a2-adversarial-fixes.test.ts`、`tests/batch-b1-policy-mcp-boundary-deny.test.ts`、`tests/batch-b2-host-convergence-timeouts.test.ts`、`tests/liveness-and-streaming-acceptance.test.ts`、`tests/process-ownership-idempotency.test.ts` 等）：**`353 / 353` 全部通过（0 失败、0 跳过）**。
- **真实远端 SSH 实机回归演练与 P0 修复（2026-12-10，目标主机 `GPU` / `Linux x86_64` / glibc 2.35）**：
  - **实机暴露的 P0 缺陷与修复**：首次在真实 SSH 主机运行编译版 `v0.2.14` `linux-x64` `phi-kernel` 时，因远端模型 `baseUrl` 为反向隧道 `http://127.0.0.1:<port>`，不在 OMP `isLeakedThinkingHealExempt` 白名单内，导致 `streamSimple` 内部必经 `wrapLeakedThinkingStream` 并在读取 `compact-v1` 剥离后的 `event.partial.content` 时立刻崩溃。已在 [native-wire-stream.ts](../../src/main/agent/engine/in-process/native-wire-stream.ts) 增加 `inflateCompactPiNativeSseStream`（在 `readSseJson` 之前为 `compact-v1` 响应按 O(1) 常数元数据骨架补齐 `partial`，不回灌累积正文与参数，保持 SSH 线缆 O(n) 与进程内 O(1)/帧），并在 [cursor-stream-reconnect.ts](../../src/main/agent/engine/in-process/cursor-stream-reconnect.ts) 与 [pi-native-compact-wire.ts](../../src/main/agent/engine/in-process/pi-native-compact-wire.ts) 通过 `isCompactNegotiated` 保持外层独立流式 `toolcall_delta` JSON 重建与签名透传；在 [pi-native-compact-wire.test.ts](../../tests/pi-native-compact-wire.test.ts) 补充了经过真实 `streamSimple` / `wrapLeakedThinkingStream` 的回归测试（`17 / 17` 通过）。
  - **实机演练结果（全量通过）**：
    - **30 KB 流式 `write trace.md`（`auto` 模式）**：9,722 个 3B 粒度 delta、`162.68 MiB` 原始二次膨胀上游经 `compact-v1` 压缩至去程 `677.02 KiB`（`246.1×` 压缩、460 ms），回程线性 `3.75 MiB`（`9,758` 帧），远端 `trace.md` 实测 `30,720` 字节 SHA-256 逐字节一致，`auto` 模式下 `0` 次 SSH 审批往返。
    - **在线 `auto -> ask` 策略切换与审批闭环**：`setToolPolicy(v2, 'ask')` 立即生效；放行 `write approved.txt` 成功落盘，拒绝 `write denied.txt` 后远端文件确认不存在且会话平稳收敛。
    - **流中途 `session.abort` 收敛与复用**：流式等待中途触发 `abort` 后 `120 ms` 内收敛，紧随的下一轮对话正常完成，无永久 `SESSION_BUSY`；远端临时目录自动清理完毕。

## 4. 明确延后与外部环境项

- **旧版 Kernel（`protocol.minor < 5`）降级往返路径**：待最低支持 Kernel 版本提升后作为独立变更删除。
- **循环守卫只读停滞指标**：待当前全部异步边界在真实运行观测后再决定是否引入。
- **外部环境核验**：真实远端 SSH 30 KB 写入实机演练已于 2026-12-10 完成；待内网注册表/证书环境可用后补充依赖安全公告核验（`npm audit`）。
