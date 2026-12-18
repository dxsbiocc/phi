# Phi 引擎升级方案（v2）：`oh-my-pi` 18.10.3 → 19.7.1

制定日期：2026-12-17（v2 第一性原理修订）  
基线提交：`594594c1`（`main`，`chore(release): prepare v0.3.1`）  
升级分支：`chore/upgrade-omp-19-7`  
隔离工作区：`/Users/dengxsh/Downloads/Work/App/Phi/.omx/worktrees/upgrade-omp-19-7`  
上位规范：`docs/runtime/omp-upgrade-runbook.md`、`AGENTS.md`、`docs/roadmap/internal-beta-implementation.md`

---

## 1. 升级目标与双变量解耦策略

| 维度 | 当前基线 | 目标冻结值 | 策略说明 |
| :--- | :--- | :--- | :--- |
| 捆绑 Bun 运行时 | `1.3.14` | `>=1.4.4`（冻结单一稳定版，如 `1.4.5`） | **Commit 1 独立升级并验证**，与 OMP 升级解耦 |
| `@oh-my-pi/pi-coding-agent` | `18.10.3` | `19.7.1` | **Commit 2 升级**，精确版本锁，禁止范围/latest |
| `@oh-my-pi/pi-natives` | `18.10.3` | `19.7.1` | 必须与 `pi-coding-agent` 严格同版本 |
| 完整 `@oh-my-pi/*` 传递闭包 | `18.10.3`（含 6 平台 natives） | `19.7.1` | 覆盖 `pi-ai`、`pi-agent-core`、`pi-catalog`、`pi-tui`、`pi-utils`、`pi-wire` 等全部包 |
| 本地补丁（`patches/`） | 2 份（11 文件） | 逐 hunk 归因削减后生成 | 目标是**消灭上游已原生覆盖的技术债**，仅保留确需补丁 |

**核心工程原则（第一性原理）**：
1. **Fail Fast 先探雷**：在投入时间改三端校验值与测试夹具前，先用 30 分钟 Spike 把 `19.0–19.7` 累计编译错误、patch 冲突、`legacy-pi-virtual-module` 兼容性与 SQLite 记忆表 schema 差异全部暴露出来。
2. **单变量控制**：严格分为 **Commit 1（仅升 Bun，仍配 OMP `18.10.3`）** 与 **Commit 2（再升 OMP `19.7.1`）**，避免运行时回归与 SDK 回归混在一起无法二分定位。
3. **数据不可逆性敬畏**：代码可 `git revert`，但磁盘上的 SQLite 记忆库与 `.jsonl` 会话日志升级后未必可降级；所有实验必须使用隔离 `agentDir` 副本，严禁直连日常 `~/.phi`。

---

## 2. 边界条件与不可违背红线（Boundary Conditions）

### 2.1 范围与工作区边界
1. **只做引擎/运行时升级与必要兼容适配**：不附带新 UI、公共分发改动或无关重构。
2. **独立依赖目录**：所有安装、构建、测试均在 `.omx/worktrees/upgrade-omp-19-7` 内完成，严禁借用主工作区旧 `node_modules`。
3. **禁止手改 `node_modules`**：任何上游改动必须通过 `bun patch` 落盘到 `patches/` 并登记在 `package.json#patchedDependencies`。

### 2.2 架构与代码边界
1. **引擎边界收敛**：`@oh-my-pi/*` 运行时导入必须收敛在 `src/main/agent/engine/`（及既有终端/构建白名单），严禁向 `src/renderer/` 或外层会话管理泄漏上游类型与版本判断。
2. **白名单克制**：`scripts/engine-boundary-allowlist.json` 不得为消报错随意扩张或使用通配符；新增项必须写明用途与 `keep`/`remove` 计划。
3. **文件行数与命名红线**：`src/main/index.ts ≤ 3985` 行；常规 `src/main/` 模块 `≤ 1000` 行；`src/` 与 `scripts/` 新增文件/符号/环境变量/注释禁止嵌入版本号后缀（如 `_v19`、`V2`）。
4. **独立注册表构建隔离**：`scripts/packages/build-registry.ts` 保持纯 Node 可打包（`tests/registry-builder-bundle.test.ts`）。

### 2.3 安全、完整性与状态不可逆性边界
1. **官方完整性闭环**：`bun.lock` 中所有 `@oh-my-pi/*` 与新增传递依赖的 SHA-512 必须与 npm 官方 `dist.integrity` 一致；三端 Bun（`darwin-arm64`/`linux-x64`/`win32-x64`）双 SHA-256 与 `scripts/build-kernel.ts` 跨平台 `pi-natives` SHA-512 全部核验。
2. **SQLite 记忆库与持久化 Schema 护栏**：
   - `src/main/agent/engine/omp-internals.ts` 直接对 OMP 记忆库执行原生 SQL（操作 `stage1_outputs`、`jobs`、`threads` 表）。升级前必须逐行核对 `19.7.1` 的 `memories/storage` 建表/迁移语句，确认表名、列名、状态枚举（`'failed'`/`'running'`/`'pending'`、`job_key`、`last_success_watermark`、`updated_at`）完全兼容。
   - 核查 `.jsonl` 会话头与压缩记录格式变化（对照 `rpc/session-storage/remote-preflight.ts`），明确记录是否可安全回退到 `18.10.3`。
   - 人工与实机测试必须使用独立隔离的 `agentDir` 副本，不得直接读写日常生产 `~/.phi`。
3. **多会话同进程隔离不可退化**：单 `phi-kernel` 内并发多会话时，`AgentRegistry`、`agent://`、`artifact://`、`history://`、`irc/messaging`、`eval-runner`、`AgentOutputManager` 的隔离必须保持 100%。
4. **MCP stdio 所有权门槛**：`src/main/agent/engine/mcp/owned-stdio-transports.ts` 在更新 `PINNED_OMP_VERSION` 放行前，必须核实 `19.7.1` 的 `StdioTransport.prototype.connect`/`close`/`Bun.spawn` 仍满足子进程归属捕获语义。
5. **安全策略与凭据边界**：私有 `startup-policy.json` 继续禁用 5 个 discovery provider；自动化测试只允许 loopback 与合成凭据；远程资源缺失绝不回退本机同名文件。

### 2.4 验证与宣称边界（Anti-Bypass）
1. **严禁放宽验收口径**：禁止通过修改/放宽断言、拉长超时、新增 skip 强行变绿。
2. **生产默认路径实证（`AGENTS.md`）**：能力发现、动态工具注册与提示词注入必须通过真实生产入口（默认参数）拦截最终 LLM 请求载荷（`systemPrompt` + `tools`）进行断言。
3. **隔离证据与实机证据严格分层**：回环 provider / local shell fixture 通过 ≠ 真实外部 Provider / OAuth / SSH 服务器 / Finder 打包实测通过；未执行项必须标「待人工验证」。

---

## 3. 改动面清点与 Patch 逐 Hunk 处置表

### 3.1 第一层：版本锁与构建脚手架（低风险）
- `package.json`：`@oh-my-pi/pi-coding-agent`、`@oh-my-pi/pi-natives`、`patchedDependencies`
- `resources/runtime/manifest.json`：Bun `1.3.14` → 目标 `1.4.x`（三端 URL + `sha256` + `executableSha256`）
- `src/main/agent/engine/omp-version.ts`（`PINNED_OMP_VERSION`）
- `src/main/agent/engine/phi-extension/lib/rpc-config.ts`（`RPC_BOOTSTRAP_OMP_VERSION`）
- `scripts/build-kernel.ts`：`NATIVE_VERSION` 及 `linux-x64`、`win32-x64` 的 `pi-natives` tarball URL、`folder`、`sha512`
- `tests/` 中硬编码 `'18.10.3'` 的约 20+ 处断言

### 3.2 第二层：白名单内函数与内部子路径迁移（中低风险，靠 `tsc` 兜底）
全量收敛在 `scripts/engine-boundary-allowlist.json`：
1. **非 MCP 内部封装**：`omp-internals.ts`（含 `OmpTypeCompatibilityChecks`）、`omp-cursor-wire.ts`、`omp-web-search.ts`
2. **配置注册表**：`in-process/settings.ts`（11 个子路径）、`in-process/subagents.ts`（`exec/settings`）
3. **会话工厂与扩展**：`in-process/session-factory.ts`（`legacy-pi-coding-agent-shim`、`modes/runtime-init`）、`specialist-tool-call-extensions.ts`、`research-read-extension.ts`
4. **MCP 适配层（6 文件）**：`engine/mcp/{configured-stdio-tools,featured-mcp-auth,oauth,omp-mcp,owned-stdio-transports,types}.ts`
5. **Native 终端**：`src/main/terminal/terminal-{supervisor,worker}.ts`（`Process`、`PtySession`）

### 3.3 第三层：Patch 逐 Hunk 归因与削减表（Spike 阶段逐行填写）

目标：**先查上游是否已原生解决或提供公开 API，仅对仍缺口的项保留 patch**。

| 补丁包 | 目标文件 | 原解决根因 | `19.7.1` 上游现状（Spike 实查） | 处置结论 |
| :--- | :--- | :--- | :--- | :--- |
| `pi-ai` | `src/providers/cursor.ts` | Cursor 内置 `Task`/`subagentAwait` 桥接本地 `task`/`wait` | 已重构为 handler 对象映射表（`subagentArgs: args => ...`），仍返回 `NOT_IMPLEMENTED_SUFFIX` | **保留（轻量重写）**：按新映射表重写 ~30 行 |
| `pi-ai` | `src/types.ts` | `CursorExecHandlers` 新增 `subagent`/`subagentAwait` 类型 | 接口移至 2076 行，仍无 `subagent`/`subagentAwait` | **保留（重定位）** |
| `pi-coding-agent` | `src/cursor.ts` | `CursorExecHandlers.subagent` 同步等待循环 | `git apply --check` **CLEAN** | **保留（直接复用）** |
| `pi-coding-agent` | `src/async/job-control.ts` | `runningAgentsOutsideJobs` 按会话过滤 | `git apply --check` **CLEAN** | **保留（直接复用）** |
| `pi-coding-agent` | `src/eval/session-id.ts` & `src/session/eval-runner.ts` | 内存会话补充 `getSessionId` 防同 cwd 冲突 | `git apply --check` **CLEAN** | **保留（直接复用）** |
| `pi-coding-agent` | `src/internal-urls/artifact-protocol.ts` | `artifact://` 严格限定 `pinnedDir` 不回落他会话 | 文件及 `artifact://` 协议已**移除**（由 `attachment://`/`session://` 替代） | **删除该 hunk**（需同步确认 Phi 无残留 `artifact://` 假设） |
| `pi-coding-agent` | `src/registry/agent-registry.ts` | 多会话同进程 `inSameSession` / `#sessionOwner` 隔离 | 仍无 `inSameSession`/`#sessionOwner`，`listVisibleTo` 移至 588 行 | **保留（rebase 移植）** |
| `pi-coding-agent` | `src/irc/messaging.ts` | `executeSend` 阻断跨会话消息 | 仍无跨会话阻断，上下文偏移 | **保留（rebase 移植）** |
| `pi-coding-agent` | `src/internal-urls/agent-protocol.ts` | 跨会话 `agent://` 进度与产物目录隔离 | `artifactsDirsFromRegistry` 签名变化，上下文冲突 | **保留（rebase 移植）** |
| `pi-coding-agent` | `src/internal-urls/history-protocol.ts` | `history://` 名册与查找按 `rootSessionFile` 隔离 | 仍无跨会话过滤，上下文冲突 | **保留（rebase 移植）** |
| `pi-coding-agent` | `src/internal-urls/registry-helpers.ts` | `artifactsDirsFromRegistry` / `sessionFilesFromDisk` 边界锁定 | 新增 `diskTranscriptsOnly` 等选项，上下文冲突 | **保留（rebase 移植）** |
| `pi-coding-agent` | `src/task/output-manager.ts` | `#allocateUnique` 查全局 `AgentRegistry` 防重名 | `#allocateUnique` 移至 133 行，上下文冲突 | **保留（rebase 移植）** |

**Spike 额外实查结果（2026-12-17）**：
- **MCP 传输层重构（重要）**：原 `src/mcp/transports/stdio.ts` 已移除，迁至 `src/mcp/host/stdio-upstream.ts`（`export class StdioUpstream implements MCPTransport`），且 `connect(spawn, signal)` 改为注入 `spawn` 工厂并返回 `ManagedChild`；`src/main/agent/engine/mcp/owned-stdio-transports.ts` 需按新架构重新对接。
- **SQLite 记忆库 Schema 零破坏**：`src/memories/storage.ts` 中 `threads`、`stage1_outputs`、`jobs` 表及 `memory_stage1`、`worker_id`、`ownership_token`、`last_success_watermark` 列均保持兼容。
- **内核虚拟模块钩子健在**：`scripts/legacy-pi-virtual-module.ts`、`src/extensibility/legacy-pi-coding-agent-shim.ts`、`src/modes/runtime-init.ts`、`src/registry/agent-lifecycle.ts` 均保留在原路径。
- **`.jsonl` 会话格式与回退边界（P2 实查）**：`CURRENT_SESSION_VERSION` 维持 `3`；`SessionHeader` 与 `CompactionEntry` 仅增可选字段（`origin?`/`forkTrigger?`/`forkedAt?`/`branchOf?`/`continuationOf?`、`idle?`）；新增自定义条目 `committed-head`/`tan-fork-boundary` 可被 `18.10.3` 忽略。**但 `19.7.1` 新增 `ResetBoundaryEntry`（`type: "reset_boundary"`，由 `/clear` 写入），若在 `19.7.1` 执行过 `/clear` 后回退 `18.10.3`，旧版上下文重建器无法识别该边界，可能导致清屏前历史重现**；回退前仍须备份 `agentDir`。
- **Phi `artifact://` 残留清单（P2 实查）**：全仓共 6 文件存在引用需随 `19.7.1` 移除 `artifact://` 一并审视/适配：`src/main/agent/engine/phi-extension/lib/phi-main-system-prompt.ts:35`、`scripts/bench-capability-eval.ts:97`、`tests/engine-rpc-session-shake-assets.test.ts`、`tests/helpers/rpcSessionVerificationExtension.ts`、`tests/omp-cursor-subagent-patch.test.ts:134`、`tests/phi-main-agent-policy.test.ts:355`。
- **Bun `1.4.5` 离线缓存 ABI 实证（P1 实查）**：`src/main/agent/envs/applications/bun-cache.ts` 的 Wyhash 离线缓存目录算法在真实 Bun `1.4.5` 下已通过 `tests/envs-application-bun.test.ts`（23/23 PASS，含 prerelease+build 校验）；`tests/omp-bridge-model-gateway.test.ts`（10/10）、`tests/engine-model-gateway-vendor-parity.test.ts` + `tests/omp-cursor-subagent-patch.test.ts`（18/18）、`build:kernel --target win32-x64` 均已通过。
- **Bun `1.4.5` 官方 `SHASUMS256.txt`**：
  - `bun-darwin-aarch64.zip`: `b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10`
  - `bun-linux-x64.zip`: `94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb`
  - `bun-windows-x64.zip`: `815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30`

### 3.4 高敏底层钩子与远程运行时版本代差
1. **编译内核与底层钩子**：
   - `scripts/build/kernel-legacy-pi-virtual-module.ts`（`__renderLegacyPiVirtualModule`）
   - `in-process/pi-native-compact-wire.ts`（`kStreamingPartialJson`、`pi-utils/json-parse`）
   - `in-process/model-gateway.ts`（`auth-gateway/server`、`transport-fetch`；**同步留意 Bun 1.4.x `node:http2` 客户端回归风险**）
   - `phi-extension/{rpc-entry.ts,extensions/rpc-child-control.ts}`（`registry/agent-lifecycle` queued cancellation & CAS）
   - `phi-extension/extensions/{rpc-subagents.ts,rpc-task-definition-verifier.ts}`（`InternalUrlRouter`、`task/agents`）
   - `in-process/capability-refresh.ts`（验证 `v19.7` `WireTools` 默认缓存保护下动态工具是否立即生效）
2. **远程运行时版本代差边界**：
   - 核实远程部署链路中 `RPC_BOOTSTRAP_OMP_VERSION` 与 `phi-kernel` / 远端 `omp-natives/<version>` 的版本匹配逻辑；
   - 明确「桌面端 `19.7.1` 连接已部署 `18.10.3` 的旧 GPU/Linux 主机」行为：自动部署新版本到独立版本目录并原子切换，保留已验证旧版本目录以便回退，旧版本不兼容的在途状态不得静默接管。

---

## 4. 分阶段执行计划（Fail-Fast + 单变量拆分）

| 阶段 | 核心任务 | 退出门禁（Exit Gate） |
| :--- | :--- | :--- |
| **Phase 0：采集量化基线** | 在基线 `594594c1` 记录 5 项非功能性基线数据（见 5.2 节） | 基线数字入档 |
| **Phase 0.5：30 分钟 Fail-Fast Spike** | ① 拉取 `19.7.1` npm 元数据与 `engines.bun`；② 在隔离 worktree 试装 `19.7.1`；③ 跑 `tsc` 统计真实报错清单；④ 对两份 patch 跑冲突检查并填完 3.3 处置表；⑤ 检查 `legacy-pi-virtual-module`、SQLite `memories/storage` schema、`StdioTransport` 实现 | 输出《Spike 风险与冲突报告》；如遇架构级大重构在此止损决策 |
| **Phase 1（Commit 1）：仅升级 Bun** | 更新 `resources/runtime/manifest.json` 到目标 Bun `1.4.x`（三端 URL + 双 SHA-256），仍配 OMP `18.10.3`，跑 `bun:fetch`、`build:kernel`、`smoke:terminal-*`、`test:main`（重点验证 Cursor HTTP/2 网关与 Windows target 编包） | Bun 单独升级全绿，形成独立可回退 Commit 1 |
| **Phase 2（Commit 2a）：OMP 依赖 + Patch 削减移植** | 锁定 `19.7.1` 完整闭包并核对全部 SHA-512；按 3.3 处置表用 `bun patch` 生成精简后的 `19.7.1` 补丁 | `bun.lock` 闭包 100% 一致；补丁干净应用 |
| **Phase 3（Commit 2b）：版本锁、接口迁移与编译修复** | 同步 `omp-version.ts`、`rpc-config.ts`、`build-kernel.ts`、`owned-stdio-transports.ts` 及测试断言；修复所有 `typecheck` 与边界检查报错 | `typecheck`、`engine-contract` tsconfig、`check:engine-boundary`、`check:main-boundaries` 全 0 退出 |
| **Phase 4（Commit 2c）：行为适配与内核/打包构建** | 适配 `capability-refresh.ts`（`WireTools`）、RPC 审批 `parentToolCallId`、自定义端点 `maxTokens` 护栏；验证 `build:kernel`、`build`、`check:asar-unpack`、`lint` | 所有构建与静态门禁 0 退出，量化指标无异常膨胀 |
| **Phase 5：分层自动化验收** | 跑定向高危回归 → 生产默认接线 E2E → `smoke:terminal-*` → `test:main` → `caffeinate -is -- bun run test` 全量 | 0 failed、0 cancelled、既有 skip 不变、原始日志留档 |
| **Phase 6：隔离 `agentDir` 人工实测与审查** | 用隔离 `agentDir` 副本跑离线打包 `Phi.app`、真实 Provider、旧 `18.10.3` 会话恢复与（若适用）远程 SSH 实测；更新 `omp-upgrade-runbook.md` 记录 | 独立审查 APPROVE，待明确授权后合入 `main` |

---

## 5. 验收标准（Acceptance Criteria）

### 5.1 强制自动化门禁（全部退出码 0）

在 `.omx/worktrees/upgrade-omp-19-7` 根目录执行（涉及 Bun 的测试前置 `$PWD/resources/runtime/bun/darwin-arm64` 到 `PATH` 并设置 `PHI_BUN_PATH`）：

```sh
# 1. 类型与架构边界
bun run typecheck
node_modules/.bin/tsc --noEmit -p tests/engine-contract/tsconfig.json
bun run check:architecture
bun run check:main-boundaries
bun run check:engine-boundary

# 2. 内核编译、应用构建、ASAR 解包闭包与 Lint
bun run build:kernel
bun run build
bun run check:asar-unpack
bun run lint

# 3. 高危定向回归（补丁、内部接口、桥接、压缩线协议、生产默认接线、MCP stdio、部署）
node --import ./scripts/test-loader.mjs --test --test-timeout=90000 \
  tests/omp-cursor-subagent-patch.test.ts \
  tests/engine-omp-internals.test.ts \
  tests/omp-bridge.test.ts \
  tests/omp-bridge-model-gateway.test.ts \
  tests/pi-native-compact-wire.test.ts \
  tests/capability-production-default-wiring.test.ts \
  tests/engine-contract.test.ts \
  tests/engine-remote-omp-deployment.test.ts \
  tests/approval-wait-handler-timeout.test.ts \
  tests/registry-builder-bundle.test.ts

# 4. Native 终端与主进程集成
bun run smoke:terminal-host
bun run smoke:terminal-manager
bun run smoke:terminal-stress
bun run test:main

# 5. 冻结代码标准全量测试（防休眠，不改并发/超时/跳过条件）
caffeinate -is -- bun run test
```

### 5.2 非功能性量化基线对比（防静默退化）

| 指标 | `18.10.3` 基线（Phase 0/1 实测） | `19.7.1` 实测 | 验收红线 |
| :--- | :--- | :--- | :--- |
| `phi-kernel` 二进制体积（`darwin-arm64` / `win32-x64`） | `140,512,386 B`（134 MiB，Bun 1.4.5） / `159 MiB`；`pi_natives.darwin-arm64.node` `98,305,504 B`（94 MiB） | `137,540,226 B`（131.2 MiB，**-2.1%**）/ `win32-x64` 待 CI 采集；`pi_natives.darwin-arm64.node` `144,422,800 B`（137.7 MiB，**+46.9%**，源于 `19.7.1` 上游 `brush-shell` / `pi-natives` 扩展模块） | 无异常暴涨（若增幅 >15% 须说明具体新增依赖） |
| `app.asar.unpacked` 体积 | 待 Phase 6 离线打包采集 | 待 Phase 6 离线打包采集 | 仅含必要原生/worker 闭包，无误打包测试或大资产 |
| 请求边界 Token（`systemPrompt + liveResourceBlock + tools`） | 待 Phase 5 生产默认接线实测对照 | 待 Phase 6 隔离 `agentDir` 实测对照（`tools.commands` / `mcp.evalNamespaces` 已在 `settings.ts` 显式关闭，避免工具面漂移） | 不得破坏既有 `-31%` 提示词优化成果（增幅 >5% 须排查） |
| 长会话压缩后 RSS 内存 | 待 Phase 5/6 实测对照 | 待 Phase 6 实测对照 | 压缩后显著回落（验证 `#23077`） |
| `bun run test` 总耗时与用例统计 | 主仓 `594594c1` 只读实测：`10,273` 用例 / `42` suites / `17` skipped / `0` todo / `728.1s`（注：主仓父目录受沙箱 `CouldntReadCurrentDirectory` 影响致 33 项 Bun 子进程用例失真，worktree 内同类用例已验证 100% 通过） | `10,270` 用例 / `42` suites / `10,245` pass / `0` cancelled / `18` skipped / `0` todo / `549.0s`（`-24.6%`）；余 5 项仅受 macOS 沙盒限制（3 项 Electron GUI Seatbelt 阻断、1 项 `remote-ssh-real-identity` 本地 `sshd` 不可达、1 项 `background-shell-ui-e2e` Step 7 依赖 setuid `/bin/ps`），2 项并发偶发项已修复并通过定向复跑 | 0 非沙盒失败、0 cancelled、skip/todo 与基线一致 |

### 5.3 关键行为级验收矩阵

| 验收项 | 必须验证的预期行为 |
| :--- | :--- |
| **动态插件/工具热启（`WireTools`）** | 会话中安装/启用插件后，新工具在下一轮立即下发给模型并可调用；未改工具时保持提示词缓存命中 |
| **多会话同进程隔离** | 同进程双会话的 `agent://`、`artifact://`、`history://`、`eval` 与子智能体互不可见，停止 A 不影响 B |
| **SQLite 记忆库与旧历史** | `omp-internals.ts` 原生 SQL 与 `19.7.1` 记忆库 schema 兼容；`18.10.3` 真实会话在 `19.7.1` 正常打开续聊且无隐式重放 |
| **Cursor 桥接与断流恢复** | 内置 `Task` 经 `task`/`wait` 正常结算；纯文本截断、工具后截断、queued stop 与实时停止均按真实 journal 终态收口 |
| **RPC 审批与 `maxTokens`** | 审批解析兼容 `toolCallId` + 可选 `parentToolCallId`；审计自定义端点 `maxTokens` 防止解除 64k 上限后触发上游 400 |
| **MCP stdio 所有权** | 超时/取消/会话关闭时所有 stdio 子进程可靠回收，无孤儿进程 |
| **远程版本代差** | `19.7.1` 桌面端连接旧 `18.10.3` 远端主机时按新版本独立目录原子部署并保留旧版本目录 |

### 5.4 人工与实机验收清单（隔离 `agentDir` 执行，未执行须标「待人工验证」）

| 项目 | 实测内容 | 验收口径 |
| :--- | :--- | :--- |
| **离线桌面打包** | `electron-vite build && electron-builder --dir --publish never -c.electronDist=node_modules/electron/dist` | `Phi.app` 启动正常、`smoke:terminal-packaged` 指向真实 `.app` 通过、退出无残留 worker |
| **真实本地 Provider** | 隔离 `agentDir` 下真实 API Key/OAuth 登录、read/edit/bash、审批弹窗、中断、旧 `18.10.3` 会话恢复 | 全程无报错，无隐式重放 |
| **真实远程 SSH（若适用）** | 目标 Linux 主机部署 `19.7.1` 运行时，执行读写/审批/断线重连 | 哈希与版本校验通过，失败不回落 `~/.omp` 或本机文件 |

---

## 6. 回退与风险应急预案

1. **分支内零成本回退**：所有改动隔离在 `.omx/worktrees/upgrade-omp-19-7`（且 Commit 1 / Commit 2 解耦），主仓库 `main`（`594594c1`）与主 `node_modules` 零污染。
2. **代码 + 数据双层回退**：合入 `main` 后若需回退，除成套 revert 代码与锁文件、在干净工作区重装旧依赖与重建 `phi-kernel` 外，必须先备份 `~/.phi` 下受影响的 SQLite 记忆库与会话文件，严禁未经 schema 核验直接用 `18.10.3` 写入 `19.7.1` 迁移过的库。
3. **Spike 止损点**：若 Phase 0.5 发现 `19.7.1` 对 `AgentRegistry`、`legacy-pi-virtual-module` 或 SQLite 记忆表做了破坏性大重构，先停止机械改动并输出冲突评估报告再决策。
