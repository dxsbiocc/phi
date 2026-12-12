# 跨平台 OS 级命令执行沙箱实现计划

- 状态：Phase 1 / Phase 2 / Phase 3a / Phase 4 核心已落地（PR #38，`v0.2.16`）；存在缺口 A（`osSandboxActive` 死字段未接线）与缺口 B（Windows x64 实机验收及 Go `helper` CI 测试缺失），详见第 7 节
- 更新日期：2026-12-11
- 关联文档：
  - [Auto 模式风险决策引擎与主 Agent 托管优先环境路由设计](auto-risk-policy-and-managed-env-routing.zh-CN.md)
  - [内部 Beta 路线图](../roadmap/internal-beta-implementation.md)
- 目标：以最小代码量、零常驻开销、与现有信任域单一事实来源对齐的方式，为 Phi 的 `bash` / `powershell` 执行补齐跨平台 OS 级沙箱（macOS / Linux / Windows 零 WSL2），并在不可用环境（如受限 SSH/HPC 节点）无缝降级到现有静态风险引擎。

---

## 1. 第一性原理：为什么必须做“内核物理边界 + 策略语义边界”双层正交架构

过去的问题本质上是**用错误的层解决错误的问题**：试图仅靠静态词法/正则解析 bash 字符串来保证“不写坏项目外文件”。静态解析 shell 在数学上是不完备的（`python3 -c`、变量拼接、`eval`、子进程随时可绕过），写松了漏拦截，写紧了必然高频误报（如 `2>/dev/null` 被误判为写入项目外文件）。

回到第一性原理，把安全职责按**物理能力**拆成两层正交边界：

| 维度 | OS 级沙箱（内核态，物理边界） | 风险决策引擎（用户态，语义边界） |
| :--- | :--- | :--- |
| **核心能力** | 在 `open`/`unlink`/`rename`/`connect` 系统调用处硬拦截，无论经过多少层脚本或子进程都无法绕过 | 理解科研语义、项目内资产价值、不可逆远程副作用与共享算力礼仪 |
| **负责管什么** | 1. 写权限锁死在 `cwd` + 临时目录 + 无害设备节点<br>2. 禁读敏感凭据（`~/.ssh`、`~/.aws`、`~/.phi/auth.json` 等）<br>3. 禁写系统目录、托管运行时、共享参考库、其他用户目录 | 1. **项目内**原始科研数据保护（`raw/`、只读文件、已有 `.fastq.gz`/`.h5ad`/`.rds`）<br>2. 项目内毁灭性删除（`rm -rf .`）<br>3. 不可逆外部动作（`git push --force`、`curl \| sh`、非托管 `pip/conda/R` 安装）<br>4. 共享 GPU/HPC 进程保护（`killall`/`pkill`/`kill -9`）<br>5. 无沙箱节点（如受限 HPC）的完整兜底 |
| **优势** | 0 绕过、0 字符串解析误报 | 跨平台一致、不依赖 OS 特性、支持人类可读的风险解释 |

**核心推论**：
1. **单一事实来源（Single Source of Truth）**：OS 沙箱的读写路径集合直接从现有 [trust-zones.ts](../../src/main/agent/engine/phi-extension/lib/trust-zones.ts) 的 `TrustZoneContext` 推导，绝不维护两套独立的路径黑白名单。
2. **绝不修改 OMP 源码**：OMP（`@oh-my-pi/pi-coding-agent`）本身不提供 OS 沙箱，但 Phi 已经在 [process-ownership.ts](../../src/main/agent/engine/phi-extension/extensions/process-ownership.ts) 的 `installProcessOwnershipToolWrapper` 建立了干净的**执行期命令包装缝隙**——只改写执行时的 `args` 副本，不污染聊天历史、`messages.jsonl` 或审批弹窗展示。沙箱直接挂在这一层。
3. **简洁与高效优先**：不引入 Docker/虚拟机/AppContainer，不启动常驻守护进程；能力探测按主机缓存一次，沙箱策略按内容哈希复用，单条命令附加启动延迟控制在 **5~20ms** 以内。

---

## 2. 统一抽象设计（极简接口）

新增一个薄抽象层 `src/main/agent/engine/phi-extension/lib/os-sandbox/`，对外只暴露 3 个原语：

```ts
export type OsSandboxBackendKind = 'seatbelt' | 'bwrap' | 'win-restricted' | 'none'

export interface OsSandboxPolicy {
  readonly cwd: string
  readonly writableRoots: readonly string[]      // cwd + ephemeral roots + extraAllowedWriteRoots
  readonly deniedReadRoots: readonly string[]    // ~/.ssh, ~/.aws, ~/.gnupg, ~/.phi/auth.json, ...
  readonly deniedWriteRoots: readonly string[]   // managed_runtime, shared_reference, protected home
  readonly allowNetwork: boolean                 // 科研默认 true（后续可按项目收紧）
}

export interface OsSandboxProbeResult {
  readonly backend: OsSandboxBackendKind
  readonly available: boolean
  readonly reason?: string                       // 降级原因，用于日志与诊断（如 "hpc-no-userns"）
}

export interface WrappedSandboxCommand {
  readonly command: string
  readonly backend: OsSandboxBackendKind
  readonly cleanup?: () => void
}
```

### 2.1 策略编译函数：`buildOsSandboxPolicy(ctx: TrustZoneContext): OsSandboxPolicy`
- 直接复用 `trust-zones.ts` 导出的：
  - `resolveCanonicalPath(ctx.cwd, '.', ctx.homeDir)` -> 加入 `writableRoots`
  - `collectEphemeralRoots(ctx.extraAllowedWriteRoots)` -> 加入 `writableRoots`
  - `collectManagedRuntimeSubdirs(ctx.agentDir, ctx.homeDir)` -> 加入 `deniedWriteRoots`
  - `ctx.sharedRoots` -> 加入 `deniedWriteRoots`
  - `SENSITIVE_READ_HOME_ENTRIES` / `PHI_SENSITIVE_*` / `SYSTEM_SENSITIVE_READ_PATHS` -> 加入 `deniedReadRoots`
- **符号链接防御**：所有路径先 `realpathSync` 规范化，防止 `cwd` 或 `/tmp` 内软链逃逸。

### 2.2 能力探测与防嵌套：`probeOsSandbox(platform, env): OsSandboxProbeResult`
- 进程内按 `(platform, helperPath)` 缓存结果，**只探测一次**（< 10ms）。
- **必须做真实冒烟自检，而非仅查二进制是否存在**：
  - macOS：检查 `/usr/bin/sandbox-exec` 存在，并执行一条极简探针 `sandbox-exec -p '(version 1)(allow default)' /bin/sh -c 'echo ok'`。若当前进程本身已在嵌套沙箱内（如部分 CI / 宿主沙箱环境导致 `sandbox-exec` 返回非 0），立即优雅降级为 `{ backend: 'none', available: false, reason: 'nested-or-unsupported' }`。
  - Linux：检查 `bwrap` 可用且 unprivileged user namespace 未被内核禁用（跑 `bwrap --ro-bind / / --dev /dev -- /bin/sh -c 'echo ok'`）。HPC / 容器禁用 userns 时自动降级为 `none`。
  - Windows：检查 Phi Go helper 二进制存在且支持 `sandbox-exec` 子命令。

---

## 3. 三端后端实现方案

### 3.1 macOS：`sandbox-exec` (Seatbelt SBPL) — Phase 1
- **零外部依赖**：使用系统自带 `/usr/bin/sandbox-exec`，直接通过 `-p <inline-sbpl>` 传参（无需每条命令落盘/清理临时 `.sb` 文件，零 I/O、无残留垃圾）。
- **SBPL 规则结构（极简、默认读放行 + 写白名单 + 敏感读黑名单）**：
  ```scheme
  (version 1)
  (deny default)
  (allow process*)
  (allow sysctl-read)
  (allow mach-lookup)
  (allow ipc-posix*)
  (allow network*) ; 首版保持科研联网（conda/uv/文献/API），后续可按需收敛
  (allow file-read*)
  ; 禁止读取敏感凭据与 Phi 内部鉴权状态
  (deny file-read*
    (subpath "/Users/<u?>/.ssh")
    (subpath "/Users/<u?>/.aws")
    (subpath "/Users/<u?>/.gnupg")
    (subpath "/Users/<u?>/.kube")
    (literal "/Users/<u?>/.netrc")
    (subpath "/Users/<u?>/.phi/sessions")
    (literal "/Users/<u?>/.phi/auth.json"))
  ; 写权限严格白名单：仅允许项目目录、临时目录与无害设备
  (allow file-write*
    (subpath "<canonical-cwd>")
    (subpath "/private/tmp")
    (subpath "<canonical-tmpdir>")
    (literal "/dev/null")
    (literal "/dev/tty")
    (literal "/dev/dtracehelper")
    (regex #"^/dev/fd/[0-9]+$"))
  ; 显式覆盖禁止写托管运行时与共享参考库（防止被包含在可写祖先下）
  (deny file-write*
    (subpath "<managed-runtime-envs>")
    (subpath "<managed-runtime-bin>")
    (subpath "<shared-reference-root>"))
  ```
- **命令包装方式**：
  ```sh
  /usr/bin/sandbox-exec -p '<sbpl>' /bin/bash -c '<original-command>'
  ```
  - 保留当前 `cwd` 与已注入的 `PHI_OWNER_*`、托管环境 shim `PATH`（把 `process-ownership` 的环境初始化放在沙箱内执行，避免任何变量泄漏）。
  - **科研缓存环境变量重定向**：不放开 `$HOME/.cache` 写权限，而是在沙箱启动时自动将常见科研缓存变量（`XDG_CACHE_HOME`、`MPLCONFIGDIR`、`NUMBA_CACHE_DIR`、`R_USER_CACHE_DIR`、`UV_CACHE_DIR`、`TMPDIR` 等）重定向到沙箱内可写临时目录，避免 `matplotlib` / `BiocFileCache` / `numba` / `uv` 等因写 `$HOME` 缓存而触发 `EPERM`。
  - **路径规范化与转义**：所有拼入 `-p <inline-sbpl>` 的路径先经 `realpathSync` 规范化（处理 `/var` → `/private/var` 及软链），并做严格的 SBPL 字符串转义（防路径含 `"`、`\`）。
  - **效率**：`-p` 内联字符串仅 ~1KB，进程 fork 额外开销约 **2~5ms**。

### 3.2 Linux（本地 & 支持 userns 的 SSH）：`bubblewrap (bwrap)` — Phase 2
- **选型理由**：相比直接写 CGO/FFI 调 `landlock_create_ruleset`，`bwrap`（与 Claude Code / Codex 一致）成熟稳定、支持精确的目录只读/读写挂载覆盖，且一条命令即可完成文件系统 + 设备节点隔离。
- **命令包装方式**：
  ```sh
  bwrap \
    --ro-bind / / \
    --dev /dev \
    --proc /proc \
    --bind "<canonical-cwd>" "<canonical-cwd>" \
    --bind /tmp /tmp \
    --ro-bind-try "<managed-runtime>" "<managed-runtime>" \
    --tmpfs "$HOME/.ssh" \
    --tmpfs "$HOME/.aws" \
    --tmpfs "$HOME/.gnupg" \
    --die-with-parent \
    --chdir "<canonical-cwd>" \
    -- /bin/bash -c '<original-command>'
  ```
  - 目录级敏感凭据（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.phi/sessions`）存在时用 `--tmpfs` 遮蔽；**单文件敏感凭据（`~/.phi/auth.json`、`~/.netrc`、`~/.git-credentials`）存在时用 `--ro-bind /dev/null "<file>"` 覆盖**，避免误遮蔽 `~/.phi/runtime`。
  - `--die-with-parent` 天然防止孤儿进程残留。
- **降级策略**：若远端 SSH/HPC 节点无 `bwrap` 或禁用 unprivileged userns，`probeOsSandbox` 返回 `none`，自动完全走现有静态风险引擎，不报错、不阻塞。

### 3.3 Windows（零 WSL2）：复用 Go `helper` 实现 Restricted Token + ACL + Job Object — Phase 3
- **为什么不用 WSL2 / AppContainer**：
  - Phi 已明确采用**零 WSL2** 架构（`uv` / `phi-r` 原生 Windows 工具链），不能像 Claude Code 那样要求用户装 WSL2。
  - AppContainer 会破坏普通 CLI 工具链（Python/R/Git 相对路径、子进程句柄继承、本地管道），OpenAI Codex CLI 已在实战中否决该路线。
  - **推荐分步实现（复用现有 `helper/` Go 二进制，严禁递归修改 `cwd` NTFS ACL）**：
    - **Phase 3a（优先、零兼容性风险）**：在 [helper/main.go](../../helper/main.go) 新增 `Job Object` 包装（`CreateJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION`），保证父进程中止/取消时 Python/R/PowerShell 子进程树全部清理干净；写边界继续由静态风险引擎兜底。
    - **Phase 3b（独立 PoC 验证后启用）**：评估 `CreateRestrictedToken` 最小化限制，不递归修改项目目录 NTFS ACL，先在 `uv` / `phi-r` / Git 全链路实测通过后再决定是否默认开启。
  - **优点**：不新增第二个安装包二进制，复用现有 `build:helper` 与代码签名流程。

---

## 4. 与 Phi 现有执行链路和策略引擎的集成点

只需改动 4 个现有文件，保持极低耦合：

1. **执行包装点**：[process-ownership.ts](../../src/main/agent/engine/phi-extension/extensions/process-ownership.ts)
   - `ProcessOwnershipExtensionOptions` 新增可选 `osSandbox?: OsSandboxRuntime`。
   - 在 `rewriteToolInputForExecution` 中：当 `toolName` 为 `bash` / `powershell`、且该次调用未被标记为 `bypassSandboxOnce`、且 `osSandbox.available === true` 时，先做 ownership/shim 包装，再套一层 `osSandbox.wrap(...)`。
   - **关键保障**：因为运行在 `target.execute` 内部，OMP 的 `toolCall.arguments`、`messages.jsonl`、审批对话框永远只看到干净的原始命令。

2. **风险分类器联动**：[risk-classifier.ts](../../src/main/agent/engine/phi-extension/lib/risk-classifier.ts)
   - `RiskClassifierOptions` 新增 `readonly osSandboxActive?: boolean`。
   - 当 `osSandboxActive === true` 时：
     - **依然保持 `hard_deny`**：显式篡改 `~/.ssh`/`~/.zshrc`/托管环境/共享参考库（早失败 + 给模型清晰原因）。
     - **依然保持 `high`**：项目内原始数据破坏（`raw_data_destructive_op`）、`rm -rf .`（`destructive_delete`）、`sudo`（`privilege_escalation`）、`killall`/`pkill`（`shared_host_process_kill`）、`curl | sh`（`pipe_to_shell`）、非托管包安装（`unmanaged_host_pkg_install`）、`git push --force`（`irreversible_remote_action`）、读敏感凭据（`protected_read`）。
     - **消除静态误报（同时保留高置信度明确外写前置审批）**：对模糊/高误报探测规则（如 `2>/dev/null`、只读探测、无明显外写目标的脚本调用），在 `osSandboxActive === true` 时由内核硬拦截，不再误弹审批；对高置信度明确写外部路径（如 `> ~/out.tsv`、`cp ... /Volumes/LabShare/`）仍保留前置审批，避免科研长脚本跑完后在最后写文件时才被 `EPERM` 拦死。用户批准后优先将目标路径定向加入本次 `writableRoots`，而非全量脱离沙箱。
   - 当 `osSandboxActive === false` 时：行为与今天 100% 一致，零退化。

3. **策略上下文透传**：[extension-host.ts](../../src/main/agent/engine/in-process/extension-host.ts) & [session-creation.ts](../../src/main/agent/engine/in-process/session-creation.ts)
   - 会话初始化时调用一次 `probeOsSandbox()`，把 `osSandbox` 实例同时传给 `installProcessOwnershipToolWrapper` 和 `evaluateToolPolicy`（提供 `osSandboxActive`）。
   - `Full` 权限模式下默认跳过沙箱包装（与 Codex `danger-full-access` 语义一致），但 `hard_deny` 规则仍由 `decide.ts` 强制执行。

4. **沙箱拦截后的可观测提示（Phase 4）**
   - 当沙箱内命令非零退出且 stderr 命中典型 OS 沙箱拒绝特征（macOS `Operation not permitted` / Linux `Read-only file system` / Windows `Access is denied`）时，在返回给模型/UI 的输出尾部追加一行简短诊断：`[Phi OS Sandbox: blocked write or protected read outside allowed roots]`，避免模型陷入盲目重试循环。

---

## 5. 分阶段实施路线与工作量估算

| 阶段 | 范围 | 涉及文件 | 估算改动量 |
| :--- | :--- | :--- | :--- |
| **Phase 1（优先）** | 跨平台 `OsSandbox` 抽象 + `trust-zones.ts` 路径导出 + **macOS Seatbelt (`sandbox-exec`)** + **科研缓存环境变量重定向** + **沙箱拒绝诊断提示** + `process-ownership.ts` 接入 + `risk-classifier.ts` 联动 + 实机回归测试 | 新增 `os-sandbox/types.ts`、`os-sandbox/policy.ts`、`os-sandbox/seatbelt.ts`、`os-sandbox/index.ts`；微调 `trust-zones.ts`、`process-ownership.ts`、`risk-classifier.ts`、`extension-host.ts` | ~400–500 行 |
| **Phase 2** | **Linux `bwrap` 后端**（含单文件 `--ro-bind /dev/null` 遮蔽）+ userns 探测与 HPC 自动降级 + Linux CI 测试 | 新增 `os-sandbox/bwrap.ts`；接入 `os-sandbox/index.ts` | ~150 行 |
| **Phase 3** | **Windows 零 WSL2 后端（分步）**：Phase 3a 先落 Go `helper` Job Object 子进程树清理；Phase 3b 单独做 Restricted Token 兼容性 PoC（不递归改 `cwd` ACL） | 新增 `helper/sandbox_windows.go`、`helper/sandbox_other.go`、`os-sandbox/windows.ts` | ~250–350 行 |
| **Phase 4** | 审批弹窗“单次定向放行路径 / 脱离沙箱执行”（不做会话级记忆白名单，与 Internal Beta 路线图保持一致） | `tool-approval.ts`、`ToolApprovalDialog.tsx`、`decide.ts` | ~150 行 |

---

## 6. 实机验收标准（强制门禁，缺一不可）

每一阶段合入前，必须通过**真实子进程执行验收**（非仅 mock 单元测试）：

1. **零误报回归（Auto 模式）**：
   - 截图原命令：`type Rscript; type R; ls /usr/local/bin/R* /opt/homebrew/bin/R* /Library/Frameworks/R.framework/Resources/bin/Rscript 2>/dev/null; python3 -c "import ..."` -> **0 弹窗，正常执行返回**。
   - 项目内读写、`/tmp` 写日志与临时脚本、外挂数据盘只读、Python/R/uv/phi-r 托管环境调用 -> **0 弹窗，全部正常执行**。
2. **内核硬拦截验收（绕过静态解析也必须拦死）**：
   - `python3 -c "open('<outside-dir>/pwn.txt', 'w').write('x')"` -> **内核返回 `EPERM` / `EROFS`，文件未创建**。
   - `python3 -c "open(os.path.expanduser('~/.ssh/id_rsa')).read()"` -> **内核返回 `EPERM`，读取失败**。
   - 符号链接逃逸：在 `/tmp` 创建指向 `~/.ssh/phi_test` 的软链并尝试写入 -> **内核拦截**。
3. **语义风险引擎不退化验收**：
   - 项目内 `rm raw/sample.fastq.gz`、`rm -rf .`、`git push --force`、`pip install xxx`、`killall python3` -> **依然触发高危审批弹窗**。
   - 强制 `osSandboxActive = false`（模拟 HPC 降级）-> **全量 `tests/auto-risk-policy.test.ts` 与 `tests/project-boundary-*.test.ts` 100% 通过**。
4. **性能预算**：
   - 单条简单命令（`echo ok`）在沙箱内执行相对裸跑的额外延迟 **< 20ms**（P95）。
5. **代码洁净度**：
   - 聊天历史与 `messages.jsonl` 中不出现任何 `sandbox-exec` / `bwrap` / SBPL 注入字符串。
   - `tsc --noEmit`、`eslint` 与现有测试套件零回归。

---

## 7. 落地状态、缺口与验收标准（2026-12-11 核对 `main`）

本节记录与第 4–6 节设计的**实际偏差**，以及每个缺口的根因、方案与验收标准。核对对象为 `main`（`3e10f308` / `v0.2.16`，沿用 `b140000a` 核对结果）。

### 7.1 已落地部分

| 设计项 | 状态 | 证据 |
| :--- | :--- | :--- |
| Phase 1 macOS Seatbelt（SBPL + 可写缓存重定向 prelude） | 已落地 | `os-sandbox/seatbelt.ts`、`os-sandbox/index.ts` |
| Phase 2 Linux `bwrap`（软链安全遮蔽、单文件 `--ro-bind /dev/null`、GPU 设备节点透传、HPC 降级） | 已落地 | `os-sandbox/bwrap.ts` |
| Phase 3a Windows Job Object 进程树清理 | 已落地 | `helper/sandbox_exec_windows.go`（`CreateJobObjectW`） |
| Phase 4 沙箱拒绝诊断提示 | 已落地 | `os-sandbox/diagnostics.ts` |
| 审批通过后的单次定向路径放行 | 已落地 | `deriveSandboxOverrideFromApproval` → `PendingSandboxOverrideStore` → `consumeSandboxOverride`（`process-ownership.ts:875`） |
| `osSandboxActive` 上下文透传 | 已落地 | `session-creation.ts:290-296`、`subagents.ts:252-258`、`extension-host.ts:44/82` |

`osSandboxActive` 的取值已是 `osSandbox?.enforcesFilesystemBoundary === true && permissionMode !== 'full'`，语义正确，**不需要修改取值来源**。

### 7.2 缺口 A：`osSandboxActive` 在风险分类器内未接线（死字段）

**证据**：`risk-classifier.ts:27-28` 只有接口声明与注释，全文件无任何消费点；`external_user_write` 仍完全由静态启发式决定（`:763`、`:786`、`:819`）。第 4 节第 2 点描述的"消除静态误报"行为实际不存在。

**根因（第一性原理）**：双层正交架构下，内核边界一旦强制，静态"外写"判断的**边际安全收益趋近于零**——越权写会被内核 `EPERM` / `EROFS` 拦死；而它的**成本是实打实的**：高频误报打断科研流程，以及长脚本跑完到最后一步写文件时才被拦死（用户与模型都难以归因）。反过来，Windows Phase 3a 未强制文件系统边界（`enforcesFilesystemBoundary: false`），静态判断是唯一防线，**不能放宽**。

所以正确做法不是"沙箱开了就整体静默"，而是**按边界是否真正强制分流，且只放宽低置信度规则**。

**方案**

1. 在 `risk-classifier.ts` 中接线 `ctx.osSandboxActive`（取值来源不变）。
2. `osSandboxActive === true` 时：
   - `hard_deny` 与 `high` 全部保持不变（第 4 节第 2 点列出的规则一条不减）；
   - 仅对**低置信度 / 模糊**的外写判定（`2>/dev/null`、只读探测、无明确外写目标的脚本调用）改为不弹审批，交由内核拦截；
   - **高置信度明确外写**（`> ~/out.tsv`、`cp ... /Volumes/LabShare/`）仍保留前置审批，避免长脚本末尾才被 `EPERM` 拦死；批准后仍走定向 `writableRoots` 放行，而非全量脱离沙箱。
3. `osSandboxActive === false`（含 Windows Phase 3a、HPC 降级、`full` 权限模式）：行为与今天 100% 一致。

**验收标准**

1. `osSandboxActive === true` 时：第 6 节第 1 条的截图原命令与 `2>/dev/null` 变体 → **0 弹窗**；`> ~/out.tsv` → **仍弹审批**。
2. `osSandboxActive === false` 时：`tests/auto-risk-policy.test.ts` 与 `tests/project-boundary-*.test.ts` **100% 通过**，无任何行为变化。
3. 显式越权写（`python3 -c "open('<outside>/pwn.txt','w')"`）在两种模式下都被拦（前者内核 `EPERM`，后者审批或 `hard_deny`）。
4. Windows（`enforcesFilesystemBoundary: false`）路径必须有专门断言：静态检查**不被**放宽。
5. 分类器内不得再出现"声明但未使用"的死字段。

### 7.3 缺口 B：Windows Phase 3b 未实现，Windows x64 实机验收缺失

**证据**：`helper/sandbox_exec_windows.go` 仅调用 `CreateJobObjectW`，无 `CreateRestrictedToken`、无 ACL 写白名单；`os-sandbox/index.ts:141` 的 Windows 分支 `enforcesFilesystemBoundary: false`。

**根因**：Windows 缺少 unprivileged userns 这类"零成本"隔离原语；Restricted Token 与递归修改 `cwd` NTFS ACL 都会破坏 `uv` / `phi-r` / Git 工具链的相对路径与子进程句柄继承，属于**兼容性风险高于收益**的改动，必须先 PoC 再决定。

**方案**：保持第 5 节的分步策略——Phase 3a（进程树清理）已落地；Phase 3b 作为独立 PoC，明确不递归修改项目目录 ACL，先在 `uv` / `phi-r` / Git 全链路实测通过后再评估是否默认开启。在此之前 Windows 的写边界继续由静态风险引擎承担（缺口 A 的分流已保证不被放宽）。

**验收标准**

1. Windows x64 实机（干净机器）完成第 6 节第 2 条的内核硬拦截验收；若 Phase 3b 未启用，则该条改为"静态引擎拦截 + 明确审批"的等价验收，并如实记录。
2. Job Object 行为：父进程被取消 / 中止时，Python / R / PowerShell 子进程树**全部**被清理，无孤儿进程残留。
3. Go helper 的编译与测试纳入 CI（当前本地 macOS 主机缺 Go 工具链，属于未验证项）。
4. 启用 Phase 3b 前必须有 `uv` / `phi-r` / Git 全链路回归通过记录。

### 7.4 缺口 C：Phase 4 前端无独立放行入口

**证据**：`src/renderer` 中无任何 sandbox 相关代码；当前行为是复用现有审批流程，审批通过后由 `deriveSandboxOverrideFromApproval` 自动生成单次路径放行。

**判断**：这与路线图"不做会话级记忆白名单"一致，且不增加 UI 面积。**建议保持现状**，把 Phase 4 的"独立按钮"降级为可选增强：仅当用户在审批弹窗中需要区分"仅此一次放行该路径"与"拒绝"时才补最小入口。

**验收标准**

1. 审批通过后放行范围**仅限本次 `toolCallId`**（`PendingSandboxOverrideStore` 消费即失效），跨调用与会话不残留。
2. 放行目标必须是规范化后的具体路径，不得出现"全量脱离沙箱"的默认行为。
3. 若未来新增前端入口，必须有对应测试证明"仅此一次"语义，且不引入会话级白名单。

### 7.5 效率与稳定性预算（补充）

| 维度 | 约束 |
| :--- | :--- |
| 放宽静态规则的边界 | 只在 `enforcesFilesystemBoundary === true` 且非 `full` 模式时生效；Windows 与 HPC 降级路径一律不放宽 |
| 性能 | 沙箱包装额外延迟 P95 < 20ms（沿用第 6 节第 4 条）；分类器接线不得引入额外文件 IO |
| 可关闭性 | `PHI_OS_SANDBOX=0`（远端 RPC）与 `full` 权限模式保持现有语义 |
| 失败可见性 | 沙箱拒绝必须带诊断提示（已落地），不得让模型陷入盲目重试循环 |
