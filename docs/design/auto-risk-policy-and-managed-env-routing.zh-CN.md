# Auto 模式风险决策引擎与主 Agent 托管优先环境路由设计

- 状态：主体已落地（2026-12-11 核对 `main` `3e10f308`：风险分类器与信任域于 `be9c6e74` 落地，托管优先 shim 路由及外部绑定于 `083eb406` / `8e8e16cd` / `1c5b8260` 落地；与 OS 沙箱的 `osSandboxActive` 联动缺口见 [cross-platform-os-sandbox-plan.zh-CN.md](cross-platform-os-sandbox-plan.zh-CN.md) §7.2）
- 更新日期：2026-12-10
- 基线分支：`main`（`92e29704`）
- 关联文档：[内部 beta 路线图](../roadmap/internal-beta-implementation.md)、[Phi 运行时基座](phi-runtime-foundation.md)

---

## 1. 背景与根因诊断

### 1.1 实机暴露的两类核心体验缺陷

1. **Auto 模式频繁误弹审批，且真正的危险未受控**
   - 在 `Auto` 模式下，主 Agent 执行常规分析命令时，只要命令中包含 `/tmp/short4.log`、`/tmp/*.py` 或主 Agent 查看 `ScientificAudit` 产生的 `/private/var/folders/.../T/phi-audit-runs/run_2`，便会反复触发 `Accessing path outside project` 审批弹窗。
   - 根本原因不在“漏了一个 `/tmp` 白名单”，而在当前策略模型把**“路径是否在 `cwd` 内”机械等同于“是否危险”**：
     - [decide.ts](../../src/shared/tool-policy/decide.ts) 对所有权限模式（`ask` / `auto` / `full`）无条件拦截 `outsideProject`，同时对项目内所有工具仅凭 `permissionMode !== 'ask'` 一律放行。
     - 结果是：**项目内真危险（如 `rm -rf`、`git push --force`、`curl | sh`、原地删改不可再生原始数据）完全不拦，项目外无害操作（写 `/tmp` 日志、只读外部数据）却反复打断用户**；且 `Auto` 与 `Full` 几乎没有区分度。
     - 为消除误报，[project-boundary.ts](../../src/main/agent/engine/phi-extension/lib/project-boundary.ts) 及关联边界模块不断堆叠白名单特判（近 3000 行），陷入“打地鼠”式维护困境。

2. **主 Agent 忽视 Phi 托管环境，频繁调用宿主机系统软件**
   - 同一场科研分析中，主 Agent 经常直接执行宿主机 `python3`、`/usr/local/bin/Rscript` 等系统二进制，而不是优先使用 Phi 已构建的托管环境（`phi-python`、`phi-r` 或项目托管环境）。
   - 根因：
     - 早期约定让主 Agent `bash` 留在宿主机环境（[internal-beta-implementation.md](../roadmap/internal-beta-implementation.md)），普通主会话未传入 `record.environment`（[session-creation.ts](../../src/main/agent/engine/in-process/session-creation.ts)、[session-resource-input.ts](../../src/main/agent/engine/in-process/session-resource-input.ts)）。
     - 现有的 [environment.ts](../../src/main/agent/engine/phi-extension/lib/environment.ts) `rewriteBoundBashInput` 是为 Specialist 子 Agent 设计的**单环境强隔离**（会 `unset -v` 几乎全部宿主变量），无法直接套用于需要 Python + R + CLI 混跑的主 Agent。
     - 主 Agent 系统提示词（[phi-main-system-prompt.ts](../../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt.ts)）未注入当前可用托管环境路由信息，也未禁止硬编码系统解释器路径。

### 1.2 对现有 `decide.ts` 的定位评估

[decide.ts](../../src/shared/tool-policy/decide.ts) **不是无用代码，而是骨架完备但缺少风险评估输入**：
- **保留其核心价值**：纯函数、同步执行、本地与 SSH 共享同一套执行点裁决、fail-closed 缺省关闭、会话级授权缓存与 `plan_mode` / `xd://` 特殊规则。
- **补齐其核心缺口**：将其输入从粗糙的 `(toolClassification, outsideProject?)` 升级为结构化的 `RiskAssessment`，让 `Ask` / `Auto` / `Full` 真正建立在“操作风险等级”之上。

---

## 2. 第一性原理重评：科研分析领域的物理现实

横向参考主流 Agent Harness（Codex CLI 的 OS 沙箱优先、Claude Code 的快路径 + 沙箱 + 语义分类器、Cursor 的动作×目标分级），直接照搬通用软件工程假设在 Phi（本地 + SSH GPU/HPC 科研工作台）上会失效，原因在于 4 个本质差异：

| 维度 | 通用编程假设 | 科研分析现实 | 架构推论 |
| :--- | :--- | :--- | :--- |
| **资产可逆性** | 项目内代码在 Git 里，改坏可回滚 | **原始实验数据**（`.fastq.gz`/`.bam`/`.h5ad`/`.rds`/`.mzML`/临床原始表等）不在 Git 里，删改即永久丢失 | 即使在**项目目录内**，原地删除/覆写原始数据仍属 `high` 风险；删除中间临时脚本/缓存不是 |
| **数据目录形态** | 输入输出都在单一仓库目录内 | 数据常挂在**项目外只读数据盘/共享目录**，脚本和输出在项目内 | 项目外**非敏感路径只读**是科研高频常规操作，`Auto` 下应低摩擦放行；高危的是**写/删项目外用户目录**与**读敏感凭据** |
| **共享算力拓扑** | 单人本地机器，杀进程影响有限 | 常运行在**多人共享 GPU / HPC 节点**，且大量节点禁用 user namespace / Landlock | 不能仅靠 OS 沙箱兜底，本地与 SSH 必须共享统一风险引擎；`killall`/`pkill`/杀非本会话进程属 `high` 风险 |
| **运行时生态** | 单仓库单语言栈 | 同一场分析高频混跑 **Python + R + 生信 CLI**，且高度依赖版本口径可复现 | 不能单环境硬绑，也不能把多个 env/bin 粗暴拼进同一个 `PATH`；必须**按生态 Shim 路由 + 子进程隔离** |

### 必须守住的三层职责红线

1. **权限决策层（`RiskClassifier` + `decide.ts`）**：只负责**物理世界的不可逆破坏与安全边界**（数据破坏、凭据安全、系统/宿主环境篡改、共享算力进程安全、外部不可逆副作用）。
2. **环境路由层（Managed-First Shim Routing）**：只负责**多语言混跑不冲突 + 托管环境优先 + 可复现可观测**。
3. **科学工作流层（`ScientificAudit` / `phi_decide` / Prompt）**：负责统计严谨性、假重复、混杂因素、引用核验等**科学方法论问题**，**绝不进入权限审批弹窗**。

---

## 3. 设计方案一：基于风险分级的权限决策引擎

权限判定的本质公式：**操作风险 = 爆炸半径 × 不可逆性 × 目标敏感度**。

### 3.1 五个路径信任域（Trust Zones）

将原有的“项目内 / 项目外”二元划分重构为 5 个正交信任域（所有路径先经 `realpath` / 防符号链接穿越解析）：

| 信任域 | 包含范围 | 默认语义 |
| :--- | :--- | :--- |
| `project` | 当前项目目录 `cwd`（排除其中被识别为受保护原始数据的只读/原始资产） | 常规读写与执行 |
| `ephemeral` | `/tmp`、`/private/tmp`、`os.tmpdir()`、Phi 审计/会话临时目录（如 `phi-audit-runs`） | 临时日志、中间脚本、临时产物的读写与执行均视为常规操作（禁止符号链接逃逸到 `protected`） |
| `managed_runtime` & `shared_reference` | `~/.phi/runtime/{envs,bin}`、配置的共享参考库根目录 | 只读/可执行；**任何写入/篡改均为 `hard_deny`** |
| `protected` | `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.phi/auth.json`、`~/.phi/sessions`、shell profiles（`~/.zshrc`/`~/.bashrc`）、`/etc`、`/System`、`/Library` 等 | **写入/篡改均为 `hard_deny`；读取为 `high`** |
| `external_user` | 项目外的普通用户目录（如 `~/Documents`、其他项目目录、外挂数据盘 `/data`） | **只读为 `safe`（受控低摩擦）；写入/删除/移动覆盖为 `high`** |

### 3.2 风险分级器（`RiskClassifier`）

在执行点从工具调用提取事实（动作类型、目标信任域、命令 AST/词法模式），输出结构化 `RiskAssessment`：

```ts
export type RiskLevel = 'safe' | 'moderate' | 'high' | 'hard_deny'

export type RiskReasonCode =
  | 'protected_write'
  | 'shared_reference_mutation'
  | 'refused_xdev_call'
  | 'protected_read'
  | 'external_user_write'
  | 'raw_data_destructive_op'
  | 'destructive_delete'
  | 'privilege_escalation'
  | 'shared_host_process_kill'
  | 'pipe_to_shell'
  | 'unmanaged_host_pkg_install'
  | 'irreversible_remote_action'
  | 'unknown_or_unclassified_tool'

export interface RiskAssessment {
  readonly level: RiskLevel
  readonly reasons: readonly RiskReasonCode[]
  readonly summary?: string
  readonly targetPath?: string
}
```

#### 分级规则表

| 风险等级 | 典型触发条件 |
| :--- | :--- |
| **`hard_deny`**（绝对红线） | 1. 写入/修改/删除 `protected` 路径（凭据、核心配置、`~/.phi` 内部状态）<br>2. 写入/篡改 `managed_runtime` 或 `shared_reference`<br>3. 非法 `xd://` 设备调用 |
| **`high`**（高危 / 不可逆 / 高敏感） | 1. **敏感读取**：读取 `protected` 路径<br>2. **项目外写/删**：写入、覆盖或删除 `external_user` 路径<br>3. **破坏性删除与磁盘操作**：`rm -rf`（针对项目外、通配符大范围或项目根目录）、`dd`、`mkfs`、`truncate`/`shred` 重要文件<br>4. **原始数据保护（科研特化）**：删除、截断、原地覆写项目内只读权限文件（`mode & 0o222 === 0`）、典型原始数据目录（如 `raw/`、`data/raw/`、`raw_data/`）或大体积原始组学/数据文件（如 `.fastq.gz`/`.fq.gz`/`.bam`/`.cram`/`.h5ad`/`.rds`/`.loom`/`.mzML`）<br>5. **提权与系统改动**：`sudo`、`su`、`chmod -R`/`chown` 系统路径、修改系统服务<br>6. **共享算力进程保护（科研特化）**：`killall`、`pkill`、向非本会话登记 PID 发送 `kill -9`/`SIGKILL`<br>7. **远程代码执行与宿主机污染**：`curl/wget ... \| sh/bash/python`、宿主机未受控全局包安装（`pip install`/`conda install`/`brew install`/`Rscript -e 'install.packages(...)'`，非 Phi 托管环境工具）<br>8. **不可逆外部副作用**：`git push --force`、`git reset --hard`（存在未提交变更时）等 |
| **`moderate`**（常规有副作用） | 项目内常规代码/文档/脚本读写、分析脚本运行、`ephemeral`（`/tmp`、`$TMPDIR`、`phi-audit-runs`）的临时文件读写与脚本执行、常规网络下载（经 `download_file` 或常规非管道请求） |
| **`safe`**（只读无副作用） | 不触及 `protected` 的只读文件工具（`read`/`glob`/`grep`/`find`/`inspect_dataset`）、只读探测命令、非敏感 `external_user` 与 `shared_reference` 只读访问 |

> **注：原始数据保护的边界控制**——仅对**显式删除/原地覆写/截断**触发 `high`，**绝不拦截**读取或写入新派生路径（例如读 `raw/sample.h5ad` 写 `results/qc_sample.h5ad` 属于 `moderate`，在 `Auto` 下直接放行）。

### 3.3 三档权限模式映射（升级 `decideToolPolicy`）

| 风险等级 | `Ask`（询问） | `Auto`（自动批准） | `Full`（完全访问） |
| :--- | :---: | :---: | :---: |
| `safe` | `allow` | `allow` | `allow` |
| `moderate` | `ask` | **`allow`** | `allow` |
| `high` | `ask` | **`ask`（展示具体风险原因）** | `allow` |
| `hard_deny` | `deny` | `deny` | `deny` |

- **审批卡片体验升级**：当 `Auto` 触发 `ask` 时，不再笼统提示 `Accessing path outside project`，而是按 `RiskReasonCode` 展示清晰原因（如“检测到破坏性删除”、“尝试修改项目外用户文件”、“尝试在宿主机安装全局包”），让用户一眼看懂为什么弹窗。
- **可选二阶段演进**：95% 调用由确定性规则毫秒级判定（零延迟、零 token 成本）；后续可在本地叠加可选 OS 沙箱作为纵深防御，或对极少数静态规则无法判定的动态混淆脚本引入可选轻量语义分类器。

---

## 4. 设计方案二：主 Agent 托管优先的按生态 Shim 环境路由

### 4.1 为什么不能直接拼接多个托管环境的 `PATH`？

1. **多生态动态库冲突**：同时将 `phi-python/bin` 和 `phi-r/bin` 前置到同一 `PATH`，会造成重名底层工具与共享库（`openssl`、`libcurl`、`sqlite3`、`pkg-config`、`zlib` 等）互相抢占，引发 `Rscript` SSL/DYLD 崩溃。
2. **宿主机环境变量污染**：仅改 `PATH` 而不清理 `PYTHONHOME`、`PYTHONPATH`、`R_HOME`、`R_LIBS_USER`、`CONDA_PREFIX`，宿主机用户的 `~/.local` 或旧 conda 会静默污染托管解释器。
3. **单环境强隔离不适合主 Agent**：主 Agent 需要在同一条 bash 命令里混跑 `python3`、`Rscript`、`git`、宿主机专用生信/CUDA 工具，不能像 Specialist 那样 `unset` 掉全部宿主机变量。

### 4.2 核心架构：按生态独立解析 + 轻量 Shim 路由

- **Specialist / Skill / Notebook**：保持现有 `runInEnvironment` / `rewriteBoundBashInput` **单环境强隔离（Locked）**，确保最高可复现性。
- **主 Agent**：采用 **Managed-First Shim Routing**，每个生态（Python、R、后续可扩展生信 CLI 工具集）独立按三层优先级解析：

```
P1: 项目显式绑定 / 本会话通过 env_build 或 env_request 构建的环境（或用户显式注册的已有 HPC/CUDA conda 环境）
  ↓（未配置时）
P2: Phi 逻辑统一内置基础环境 phi:base@1（~/.phi/envs/phi-base/ 下的 uv venv/ 与按需补齐的 phi-r lib/）；未就绪时按需静默安装并在顶部状态栏提示进度，禁止静默回退到宿主机 Python/R
  ↓（仅限非 Python/R 通用命令时）
P3: 宿主机系统环境（受控透传：git、awk、tar、CUDA 工具、HPC module、商业软件等）
```

### 4.3 Shim 目录与子进程环境变量隔离规范

Phi 为当前会话维护极小的 shim 目录（如 `${TMPDIR}/phi-shims/<sessionId>/` 或 `~/.phi/runtime/shims/<sessionId>/`，仅在主 Agent 执行 `bash` 时前置到 `PATH` 首位），**只放置已就绪托管生态的入口命令**：
- Python 生态：`python`、`python3`、`pytest`（指向当前生效的 Python 托管 prefix）
- R 生态：`R`、`Rscript`（指向当前生效的 R 托管 prefix）

每个 shim 在 `exec` 真正的托管二进制前，**仅对当前子进程**执行最小必要清洗：

| 类别 | 变量清单 | 处理策略 |
| :--- | :--- | :--- |
| **强制剥离（防宿主污染）** | `PYTHONHOME`、`PYTHONPATH`、`PYTHONSTARTUP`、`PYTHONUSERBASE`、`VIRTUAL_ENV`、`CONDA_PREFIX`、`CONDA_DEFAULT_ENV`、`CONDA_SHLVL`、`MAMBA_ROOT_PREFIX`、`R_HOME`、`R_LIBS`、`R_LIBS_USER`、`R_LIBS_SITE`、`R_PROFILE_USER`、`R_ENVIRON_USER`、`LD_LIBRARY_PATH`、`DYLD_LIBRARY_PATH` | 子进程内 `unset`，并写入对应单个托管环境的干净 `PATH` / `CONDA_PREFIX` / `PYTHONNOUSERSITE=1` / `R_LIBS_USER` |
| **明确保留（科研计算上下文）** | `HOME`、`USER`、`LANG`、`LC_*`、`TMPDIR`、`TERM`、`TZ`、`CUDA_VISIBLE_DEVICES`、`HIP_VISIBLE_DEVICES`、`SLURM_*`、`PBS_*`、`SGE_*`、`OMP_NUM_THREADS`、`OPENBLAS_NUM_THREADS`、`MKL_NUM_THREADS`、`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` | 原样透传给托管解释器 |
| **显式逃生通道** | `PHI_BYPASS_MANAGED_SHIMS=1` 或直接写宿主绝对路径（仅当用户明确要求使用宿主机某特定环境时） | 允许显式绕过，不锁死高级用户 |

> **跨平台与 SSH 一致性**：macOS / Linux（含 SSH 远端）统一使用零依赖 POSIX `sh` shim 脚本；Windows 使用 `.cmd` shim 包装器。

### 4.4 会话内热更新与可观测性

1. **动态热切换**：主 Agent 调用 `env_build` 或 `env_request` 为当前项目创建/升级托管环境后，立即刷新该会话的 shim 映射表，后续 `bash` 中的 `python3` / `Rscript` 无缝切换到新环境，无需重启会话或拼接冗长绝对路径。
2. **上下文可观测性**：在主 Agent 运行时提示词中注入精简的 `<phi_runtime_environments>` 块，例如：
   - `python3 -> managed (phi:base@1 venv)`
   - `Rscript -> managed (phi:base@1 lib)`
   - 若某生态尚未就绪，标明 `pending (managed phi:base@1 will auto-install on first use)`，首次调用时静默拉取并在顶部状态栏展示进度，**不回退到宿主机 Python/R**。
3. **提示词对齐**：明确要求主 Agent 直接调用 `python3` / `Rscript`（由 Phi 自动路由到托管环境），禁止硬编码 `/usr/bin/python3`、`/usr/local/bin/Rscript` 绕过路由；缺包时优先走 `env_request` / `env_build`，禁止用宿主机 `pip`/`conda`/`install.packages` 污染宿主环境。
4. **SSH / HPC 适配**：支持在项目配置中显式注册远端已有重型 conda/CUDA 环境作为 P1 绑定，避免在 GPU 节点重复安装大体积深度学习依赖。

---

## 5. 分阶段实施计划与验收标准

两阶段均以小步、可验证增量在 `main` 上推进，不改变内部 beta 的本地+SSH 科研工作台范围。

### Phase 1：权限决策引擎重构（优先落地，根治 Auto 误弹窗与真高危漏拦）
1. 在 `src/shared/tool-policy/` 新增 `risk.ts`（5 信任域模型、`RiskLevel`、`RiskReasonCode`、`RiskAssessment`）并升级 `decide.ts` 三档映射表。
2. 将 `src/main/agent/engine/phi-extension/lib/project-boundary.ts` 拆分为**路径信任域解析**与**Shell/Eval/File 风险分类器**，放行 `ephemeral`（`/tmp`、`$TMPDIR`、`phi-audit-runs`）与非敏感 `external_user` 只读，新增原始数据保护、共享服务器 `killall`/`pkill` 保护、宿主机未受控装包与 `curl | sh` 拦截。
3. 更新审批弹窗展示逻辑（`ApprovalDetails` / `chatCopy`），直接呈现 `RiskReasonCode` 对应的中英文风险原因。
4. **验收**：
   - `Auto` 下执行 `> /tmp/short4.log`、运行 `/tmp/*.py`、主 Agent 查看 `phi-audit-runs`、只读项目外非敏感数据均 **0 弹窗**；
   - `Auto` 下执行 `rm -rf`、`sudo`、`curl | sh`、写项目外用户目录、原地删改只读/原始数据、`killall`、宿主机 `pip install` 均**精准拦截并显示原因**；
   - `Full` 下除 `hard_deny` 外均直接放行；
   - 本地与 SSH 远端单测 + 实机回归全绿。

### Phase 2：主 Agent 托管优先按生态 Shim 路由
1. 新增会话级 Shim 生成与热更新模块（支持本地 macOS/Linux/Windows 与 SSH 远端），实现 P1 > P2 > P3 解析链与子进程变量清洗。
2. 接入主会话 `bash` 执行链路与 `env_build` / `env_request` 完成回调，实现新建项目环境后热切换。
3. 在 `phi-main-system-prompt.ts` 注入 `<phi_runtime_environments>` 路由摘要与使用规范。
4. **验收**：
   - 同一条 `bash` 命令混跑 `python3` + `Rscript` + `git`，验证 Python 走 `phi-python`、R 走 `phi-r`、`git` 走宿主机，且 `PYTHONPATH`/`R_LIBS_USER` 宿主机残留不泄漏、`CUDA_VISIBLE_DEVICES`/`TMPDIR` 保留；
   - `env_request` 扩展新包后，下一条 `bash` 直接 `import` 新包成功，无需重启会话；
   - 未安装某托管生态时平滑回退宿主机并在上下文中准确标注 `host`。
