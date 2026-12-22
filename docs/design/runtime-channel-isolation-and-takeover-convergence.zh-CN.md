# 运行通道全链路隔离与远端接管状态收敛设计方案

Date: 2026-12-22
Status: Implemented & Automated-Verified
Branch: `fix/runtime-channel-isolation`

## 1. 背景与问题现象

当用户在 macOS 上已经运行打包版 Phi（例如在远端 GPU 项目中执行耗时数分钟的 Agent 任务），此时在源码目录启动开发版（`bun run dev` / `electron-vite dev`），打包版 UI 会停留在“正在处理，已耗时 X 分 Y 秒”并丢失后续所有实时事件流，而远端任务本身仍在继续运行直至完成。

## 2. 第一性原理根因分析

桌面端实时 UI 状态本质上是**单控制权 / 单写者事件流**的投影：

> 状态源（Kernel + 本地/远端持久化） → 实时事件流（Transport / IPC） → 内存投影（Main + Renderer UI）

当前架构中，开发版与打包版在 3 个层级上共享同一状态域，破坏了单控制权不变量：

1. **远端 Kernel 单控制器强抢（最直接根因）**
   - `remoteKernelPaths()` 将远端目录固定为 `<runtimeRoot>/kernel-home` 与 `<runtimeRoot>/kernel-home/agent`（`src/main/agent/engine/kernel-client/remote/commands.ts`）。
   - `kernelSocketIdentity()` 根据 `phiVersion + kernelSha256 + hash(home, agentDir, rollbackEnv)` 计算远端 Unix socket 标识（`src/main/agent/engine/kernel-client/remote/launcher.ts`）。
   - 打包版与开发版共用同一 `runtimeRoot` 和相同版本内核时，会连到远端同一个 `phi-kernel` Unix socket。
   - `launchAppRemoteKernel()` 在 `kernel.hello` 中携带 `takeover: true`（`src/main/agent/app-kernel-session-launchers.ts`），远端 Kernel 配置 `closeSupersededTransport: true`（`src/kernel/main.ts`），会立刻向打包版发送 `controller.superseded` 并关闭其连接（`src/kernel/protocol/index.ts`）。
   - 打包版 `KernelExecutionHost` 收到 `controller.superseded` 后停止自动重连并触发 `interruptHost(..., NOT_CONTROLLER)`；但 `KernelRoutedSessionDriver.prompt()` 将 `unknown` 结果降级包装成 `KernelEngineError('INTERNAL', ...)`，且活跃 `PromptRun` 的运行态未能第一时间收敛为清晰的被接管提示。
2. **本地 Agent 控制目录无条件共享**
   - `applyPhiAgentEnvironment()` 在主进程顶层无条件覆写 `env.PI_CODING_AGENT_DIR = join(homedir(), '.phi')`（`src/main/agent-env.ts`），既不区分 `app.isPackaged`，也不尊重外部显式传入的 `PI_CODING_AGENT_DIR`。
   - 两个进程同时读写同一份 `projects.json`、`sessions/`、`phi-kernel/sessions/` 与 `app-settings.json`。
3. **Electron `userData` 共享且缺少同域单实例锁**
   - `src/main/index.ts` 对打包版和开发版统一使用 `APP_NAME = 'Phi'`，共享同一个 `~/Library/Application Support/Phi`，且未调用 `app.requestSingleInstanceLock()`。

## 3. 设计原则与核心不变量

1. **不变量 A（环境域与故障域全链路隔离）**
   - 开发态（`dev`）与生产态（`prod`）是两个不同的变更与信任域，必须拥有端到端隔离的状态域：
     - 本地 Electron `userData`
     - 本地 `PI_CODING_AGENT_DIR`
     - 远端 Kernel 运行域（`home` / `agentDir` / Unix socket）
   - 同域内使用单实例锁防止双开互踢；跨域（`prod` 与 `dev`）允许安全并行运行，即使同时连接同一台 GPU 服务器也互不干扰。
   - **单一事实来源**：由 `src/main/runtime-channel.ts` 统一判定 `prod | dev` 并派生上述所有边界，避免各模块分散判断 `app.isPackaged`。
2. **不变量 B（保留单控制器架构，补齐控制权丢失时的状态机收敛）**
   - 远端 Kernel 维持单控制器（Single Controller）不变：桌面端承担 Model Proxy 反向隧道、Tool Approval 审批、Desktop MCP 与策略快照，不应改为多写者并发；同时保留 `takeover: true`，确保网络闪断/休眠/崩溃后的无感重连。
   - 当合法的同域跨设备接管发生（`controller.superseded` / `NOT_CONTROLLER`）时：
     - `KernelRoutedSessionDriver` 必须无损透传 `NOT_CONTROLLER` 错误码，不再降级为 `INTERNAL`；
     - `PromptRun` / `SessionRunnerRegistry` 与前端运行态立即收敛退出 `running`，明确向用户提示“当前由另一个连接控制此内核”。

## 4. 详细方案

### 4.1 单一事实来源：`src/main/runtime-channel.ts`

定义 `RuntimeChannel = 'prod' | 'dev'`：
- `isPackaged === true`：强制为 `prod`（不受环境变量影响，确保生产包安全）。
- `isPackaged === false`：
  - 若显式传入 `PHI_RUNTIME_CHANNEL=prod`，为 `prod`；
  - 若未指定 `PHI_RUNTIME_CHANNEL`，但显式传入了 `PI_CODING_AGENT_DIR` 且路径解析等于 `~/.phi`，则尊重用户显式 opt-in；
  - 默认均为 `dev`。

由 `RuntimeChannel` 统一派生：
1. **Electron `userData` 目录名**：
   - `prod`：保持 Electron 默认 `Phi`（兼容既有 `userData` 与 macOS Safe Storage）；
   - `dev`：`Phi-Dev`（通过 `app.setPath('userData', join(app.getPath('appData'), 'Phi-Dev'))` 在 `app.whenReady()` 之前生效）。
2. **本地 `PI_CODING_AGENT_DIR`**：
   - 若外部环境变量已显式设置非空 `PI_CODING_AGENT_DIR`，优先尊重（不再无条件覆写）；
   - 否则 `prod` 为 `~/.phi`，`dev` 为 `~/.phi-dev`。
   - 同步更新 `src/main/agent-env.ts` 与 `src/main/agent/runtime-paths.ts`，保证模块顶层初始化即可拿到正确的默认目录（在 Electron 主进程中通过 `process.defaultApp` / `app?.isPackaged` 准确识别开发态）。
3. **同域单实例锁**：
   - 在 `src/main/index.ts` 完成 `app.setPath('userData', ...)` 之后调用 `app.requestSingleInstanceLock()`；
   - 若未获得锁，立即退出（跳过窗口与后台服务初始化）；已有实例在 `second-instance` 事件中恢复并聚焦主窗口。
   - 在测试/自动化环境中支持 `PHI_ALLOW_MULTI_INSTANCE=1` 逃生开关，避免影响多实例集成测试。
4. **远端 Kernel 运行域**：
   - 在 `src/main/agent/engine/kernel-client/remote/commands.ts` / `deployment.ts` 与 `src/main/agent/app-kernel-session-launchers.ts` 中支持按 `RuntimeChannel` 派生远端 `home` / `agentDir`：
     - `prod`：`<runtimeRoot>/kernel-home`、`<runtimeRoot>/kernel-home/agent`（100% 兼容存量远端目录）；
     - `dev`：`<runtimeRoot>/kernel-home-dev`、`<runtimeRoot>/kernel-home-dev/agent`。
   - `ensureRemoteKernelDeployment` / `launchRemoteKernel` 仍复用已部署的 `<runtimeRoot>/kernel/<version>/<sha256>` 二进制，仅隔离 `home`、`agentDir` 和由此派生的 Unix socket，既节省上传/磁盘开销，又实现完全隔离。

### 4.2 控制权丢失（`NOT_CONTROLLER`）错误无损透传与状态收敛

1. **`KernelExecutionHost` 等待者结果携带结构化错误码**：
   - `RunCompletion` 支持可选 `errorCode?: KernelErrorCode`；
   - 在 `controller.superseded` / `onClose(wasSuperseded)` 结算 `activeWaiters` 时写入 `errorCode: 'NOT_CONTROLLER'`。
2. **`KernelRoutedSessionDriver.prompt()` 保留 `NOT_CONTROLLER`**：
   - 当 `completion.status === 'failed' || completion.status === 'unknown'` 时，优先使用 `completion.errorCode`（或 `this.host.isSuperseded ? 'NOT_CONTROLLER' : 'INTERNAL'`），不再把 `NOT_CONTROLLER` 降级成 `INTERNAL`。
3. **远端 `takeover` 中断时的主进程与 UI 收敛**：
   - 当 `prompt()` 因 `NOT_CONTROLLER` 抛出时，`prompt-run-execution.ts` 正常结束当前 `runnerRegistry` 运行态并记录结构化错误（带 `NOT_CONTROLLER` 码），前端停止 `正在处理...` 计时与加载态，渲染 `kernelErrorCopy.ts` 对应的 `NOT_CONTROLLER` 提示。

## 5. 验证计划

1. **单元测试**：
   - `RuntimeChannel` 解析规则（打包态固定 `prod`、开发态默认 `dev`、显式 `PHI_RUNTIME_CHANNEL` / `PI_CODING_AGENT_DIR` 覆盖、`userData` 与远端 `kernel-home-dev` 派生）。
   - `agent-env.ts` 不再无条件覆写显式 `PI_CODING_AGENT_DIR`。
   - `kernelSocketIdentity()` 对 `prod` 与 `dev` 远端目录生成不同的 socket 标识。
   - `KernelExecutionHost` + `KernelRoutedSessionDriver` 收到 `controller.superseded` 时，活跃 `prompt()` 立即以 `KernelEngineError('NOT_CONTROLLER')` 结束，而非卡死或降级为 `INTERNAL`。
2. **门禁验证**：
   - `bun run typecheck`
   - `bun run check:architecture && bun run check:main-boundaries && bun run check:engine-boundary`
   - 运行新增与相关回归测试。
