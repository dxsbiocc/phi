# Phi 一等能力原语架构设计（First-Class Capability Primitives）

- 状态：已完成（Phase 2A–2D、Phase 2E-1 [P0 加固]、Phase 2E-2 [P1 统一检索与效率]、Phase 2F [P2 远端 SSH RPC 完整同构与 §6.2 轻量可观测性] 全部落地并通过对抗式复审与全量回归验收）
- 日期：2026-12-07（修订版 v4：完成工程级第一性原理评审，补齐并发串行互斥与原子回滚、Plan Mode 阻断漏斗修复、Desktop MCP Rebind/Retire 生命周期、Prompt Cache 前缀排序与内容指纹、`ScientificAudit` 边界分级与暂存区回收、BM25 并行/分词与 Shadowing 优先级、远端同构真实状态与可观测性规格）
- 对齐路线图：[docs/roadmap/internal-beta-implementation.md](../roadmap/internal-beta-implementation.md)（P0 多会话/审批稳定性、P1 运行时基座、资源可见性、内容分发可靠性与 Scientific Trust 边界内；不污染项目目录，不扩展公网分发或 UI 编辑器范围）
- 前置阶段：第一阶段已完成启发式拦截器/预路由清理、提示词去冲突瘦身与 `ScientificAudit` 同步失败修复。

---

## 1. 背景与第一性原理诊断

### 1.1 为什么原有体系导致「功能不显、能力把握不准」？

在通用 Coding Agent（Claude Code / Codex / Cursor）中，模型与系统的交互极其简单：`强模型 + 极低摩擦的一级原生工具（read / write / edit / bash）`。

Phi 的核心差异化优势本应是**托管科研环境、验证过的生信 Wrapper 管线、专业生物数据库 MCP、领域 Plugin/Skill 以及独立科学审计**。但在原有实现中，这些能力被当成了「二等公民」：

1. **协议降级（`xd://` 伪写传输反直觉 + 隐式默认降级）**：
   - OMP 18.10 默认开启 `tools.xdev = true`，且其 `defaultLoadModeForToolName()`（`node_modules/@oh-my-pi/pi-coding-agent/src/tools/essential-tools.ts`）规定：**凡是非内置工具且未显式声明 `loadMode: 'essential'`，一律默认降级为 `'discoverable'` 并自动挂载到 `xd://`**。
   - 结果导致不仅显式声明 `discoverable` 的工具（Desktop MCP、`inspect_dataset`、`env_diagnose`、`env_build`、`resource_search`、`find_skills`）被藏进 `xd://`，连**漏写 `loadMode` 的 Skill 脚本工具（`buildScriptTools`）与 Worker 直连 Leased MCP（`MCPManager` → `refreshMCPTools`）也被静默卸载进 `xd://`**。
   - 模型调用这些工具必须走两步：`read("xd://<tool>")` → `write(path="xd://<tool>", content="转义后的 JSON 字符串")`。连 OMP 上游自身也在 `src/tools/xdev.ts` 注释中明确承认：*大多数模型没有 `xd://` 概念，把工具藏在虚拟设备分发后面会导致工具在实践上不可达*。
2. **能力视图五分五裂，且关键目录缺失**：
   - 顶层工具栏只有核心文件/终端工具；MCP 和二级工具散在 `# xd:// Tool Devices`；Skill 在 OMP 基础 Prompt 与 `<phi_live_resource_snapshot>` 中重复出现两份 `<skills>`；专家 Agent 在 `<phi_agents>`；**已安装 Wrapper 列表干脆不向主 Agent 展示**（`wrapper_search` 只存在于 `Wrapper` 子 Agent 内部）。
   - 主 Agent 无法“睁着眼”权衡能力边界，只能盲猜、盲派子 Agent，或干脆退回 `bash` 写脆弱脚本。
3. **热刷新与运行时状态断层**：
   - `capability_install` 安装新 MCP 后，`session-capability-refresh.ts` 重载了工具，却未同步更新 `session-creation.ts` 闭包中的 `desktopMcp` 引用及 `resourceSnapshot.capabilityCatalog`，导致新装能力在后续轮次中状态失步。
4. **`ScientificAudit` 边界过度一刀切，丧失实质验算能力**：
   - 原设计将“不可篡改原项目产物”等同于“完全禁止写代码和运行命令”，剥离了 `ScientificAudit` 的 `write`/`edit`/`bash` 和项目环境绑定，使其只能靠 `read` + 抽样 `inspect_dataset` 做纸面静态审稿，无法独立编写 Python/R 验证脚本重算统计量、核查 `.h5ad`/`.rds`/`.bam` 实际内容或复现关键结论。

### 1.2 第一性原理公理

从 LLM 推理机制与系统工程出发，确立以下 4 条不可动摇的设计公理：

1. **原语平权公理（Parity with `read` / `write`）**：
   - 对模型大脑而言，MCP、Plugin、Skill、Wrapper 的本质都是 **Capability（能力）**，而非 4 套互相割裂的传输协议。
   - 凡是被模型选中调用的能力工具，**必须以与 `read` / `write` 完全同级的一级原生 JSON Function Calling Schema 暴露**，彻底废除面向模型的 `write xd://<tool>` 伪文件写调用协议。
2. **认知显性公理（Single Unified Visibility）**：
   - 所有当前已安装且可用的能力（MCP、Wrapper、Skill、Plugin Specialist）必须汇聚在 **1 份统一、极简、确定性的目录视图（`<phi_capabilities>`）** 中，零隐藏、零重复；调用执行则**严格遵循各能力原有原生协议**（发现统一，执行不重造轮子）。
3. **效率与精度平衡公理（Bounded Schema + Monotonic Promotion + Prefix Locality）**：
   - 不能因平权而把上百个未使用的 MCP Schema 无脑塞进每轮请求（会导致 Token 膨胀与 Tool Confusion）；也不能每轮动态抖动工具列表或将易变目录置于静态上下文之前（会击穿 Provider KV / Prompt Cache）。
   - 解法是 **小规模直出（Zero-Hop） + 大规模受限单调原生懒加载（Bounded Deferred Native Loading） + 静态在前/易变在尾的提示词排布**。
4. **职责归位公理（Deterministic Host, Semantic Model）**：
   - **宿主负责 100% 确定性的事**：串行互斥状态机、两阶段原子提交与回滚、Prompt Cache 前缀稳定、用户审批与 Plan Mode 权限隔离、工具 Rebind/Retire 生命周期、审计暂存区围栏与资源回收。
   - **模型负责语义决策**：读统一目录 → 选定能力或搜索未装模块 → 原生调用或申请安装。**绝不再引入启发式正则拦截或软猜写锁。**

---

## 2. 目标架构：一等能力原语分层模型

整个能力系统收敛为 **「1 份统一轻目录（L0） + 3 层原生工具面（Tier 0 / Tier 1 / Tier 2）」**。

```mermaid
flowchart TD
    subgraph L0["L0 统一显性目录 (<phi_capabilities>, 确定性排序, 置于动态尾部)"]
        V1["MCP Servers & Tool Names (标注 native / activate / unavailable)"]
        V2["Installed Wrappers (id + 1行摘要)"]
        V3["Enabled Skills (name + 1行描述)"]
        V4["Enabled Specialists / Plugins (name + 职责)"]
    end

    subgraph T0["Tier 0 常驻一级原生原语 (与 read/write 同级, loadMode: essential)"]
        Core["文件/执行: read, write, edit, glob, grep, bash, eval"]
        Sci["科研/环境: inspect_dataset, env_diagnose, env_request, env_build, resource_search"]
        Cap["能力控制面: capability_search, capability_install, capability_activate, skill_run"]
        Agents["核心/已装专家: Wrapper, ScientificAudit, General, Plugin Specialists"]
        SmallMCP["小规模已连 MCP (总工具数 <= 12 时免激活直出)"]
    end

    subgraph T1["Tier 1 延迟原生原语 (总 MCP > 12 时)"]
        DefMCP["未激活 MCP 工具池 (不占初始 tools[] Schema, 永不进 xd://)"]
    end

    subgraph T2["Tier 2 统一检索层 (本地非目录已装 + 本地目录缓存 + 官网目录 + 可选外部源)"]
        Catalog["Wrappers / MCP Connectors / Skills / Plugins"]
    end

    L0 -->|"一眼可见"| T0
    T1 -->|"capability_activate(exclusive, 受总上限保护) 单调提升为一级原生"| T0
    T2 -->|"capability_search(并行) -> ready直用 或 capability_install(审批) -> 事务热刷新 + 受限自动激活"| T0
```

### 2.1 Tier 0：与 `read` / `write` 完全同级的常驻一等原语

所有以下工具显式声明 `loadMode: 'essential'`，永远以原生顶层 Function Calling 暴露，**不再挂载到 `xd://`**：

| 类别 | 工具名 | 改动说明 |
|---|---|---|
| **基础文件/执行** | `read`, `write`, `edit`, `glob`, `grep`, `bash`, `eval` | 保持不变 |
| **科研高频原语** | `inspect_dataset`, `env_diagnose`, `env_request`, `env_build`（本地）, `resource_search` | **从 `discoverable`（`xd://`）平权提升为 `essential` 一级原生**（Schema 极小，但均为科研核心高频能力） |
| **统一能力控制面** | `capability_search`, `capability_install`, `capability_activate`, `skill_run`, 以及 attach 到主会话的 Skill 声明式脚本工具 | 1) **合并 `find_skills` 进入 `capability_search`**（通过 `includeExternal?: boolean` 控制，不再藏在 `xd://find_skills`）；<br>2) **新增 `capability_activate`**（`concurrency: 'exclusive'`）替代 `read/write xd://`；<br>3) **`buildScriptTools` 显式补齐 `loadMode: 'essential'`**，修复 Skill 脚本工具被 OMP 静默塞进 `xd://` 的漏洞；<br>4) `learn` 仅在开启项目记忆时作为原生可选工具注册 |
| **专家与插件委派** | `Wrapper`, `ScientificAudit`, `General`, 及已启用 Plugin 暴露的 Specialist | 保持 `essential` 一级原生；`PlanInspect` 维持纯只读边界，**`ScientificAudit` 升级为“原项目只读 + 隔离审计暂存区可写可执行”**（见 §4.3） |
| **小规模 MCP 直出** | 已连接且启用的 `mcp__<server>__*` 工具（含 Desktop MCP 与 Leased MCP，当总数 `<= DIRECT_NATIVE_MCP_THRESHOLD`） | **直接以 `essential` 一级原生暴露**，零额外激活步骤 |

> **为什么 `DIRECT_NATIVE_MCP_THRESHOLD = 12`，且设 `MAX_ACTIVE_NATIVE_MCP = 32`？**
> - 单个 MCP 工具的 JSON Schema 平均约 150–250 tokens。12 个以内仅占 ~2–3K tokens，且与核心工具合计仍在 30–35 个工具的高精度甜蜜区；用户日常只开 1–2 个生物数据库 MCP（如 PubMed + UniProt）时，模型可**零激活直调**。
> - 若某个 MCP Server 暴露 60–80 个工具，无限制的整组激活或安装后全量激活会瞬间击穿甜蜜区。因此引入 **`MAX_ACTIVE_NATIVE_MCP = 32` 软上限**：单次整 Server 激活或安装后自动提升若会超过总活跃上限，仅提升配额内工具并在回执中返回 `deferredDueToCap` 与提示“请通过 `capability_activate({ tools: [...] })` 按需精准激活所需子集”；用户/模型显式传具体 `tools` 名单时允许按需逐个突破（给出温和提示）。

### 2.2 Tier 1：大规模 MCP 的「受限单调原生懒加载」（告别 `write xd://`）

当已连接且启用的 MCP 工具总数超过 `DIRECT_NATIVE_MCP_THRESHOLD`（12 个）时，不回退到 `xd://` 伪写协议，而是进入 **Deferred Native Tool Loading** 模式：

1. **初始态**：MCP 工具保留在会话级控制器延迟池中，**不进入请求体的 `tools[]` 数组**；其精简的 `server [activate]: tool1, tool2, ...` 清单显示在 L0 `<phi_capabilities>` 中。
2. **激活态**：模型决定使用某些工具（可按工具名或按 Server 前缀批量激活），调用一级原生工具（串行 `concurrency: 'exclusive'`）：
   ```ts
   capability_activate({
     tools: ['mcp__pubmed__search_articles', 'mcp__pubmed__fetch_abstract']
     // 也支持按 server 整组激活（受 MAX_ACTIVE_NATIVE_MCP 上限保护）：servers: ['pubmed']
   })
   ```
3. **宿主串行原子提升**：
   - 在控制器单一互斥队列中执行：计算增量 → 通过 `capabilityRegistrar.register(promoted)`（仅 Desktop 脏时）和/或 `refreshLeasedMcpTools`（仅 Leased 脏时）提交至 OMP 顶层 `activeTools`；
   - 提交全部确认生效后才落盘 `activeNames` / `pinnedActiveNames` 并递增 `revision`；若中途被取消或失败则完整回滚内存态，杜绝“目录标 `[native]` 但工具未注册”的脏状态；
   - **单调追加原则**：同会话内已激活且仍在线的工具不自动驱逐（避免工具数组抖动击穿 Provider Tool-Definition Cache）；仅在 Server 断开/禁用时做确定性下线（Retire）；
   - 工具返回结构化回执 `{ activated: [...], alreadyActive: [...], deferredDueToCap?: [...], notFound: [...] }`。
4. **下一轮直接原生调用**：模型直接以标准 Function Calling 调 `mcp__pubmed__search_articles({ query: "TP53" })`，由底层原生 JSON Schema 校验参数，零转义错误、零 `xd://` 心智负担。

### 2.3 L0：统一轻目录 `<phi_capabilities>`

改造 `src/main/agent/engine/in-process/live-resource-prompt.ts`，将原来分散在 `<skills>`、`<phi_agents>`、隐形 MCP 和缺失的 Wrapper 统一收口为一份极简、确定性排序的 `<phi_capabilities>`：

```text
<phi_capabilities>
MCP (call [native] directly; call `capability_activate` first for [activate]):
- pubmed [native]: search_articles, fetch_abstract, get_citations
- chembl [activate]: search_molecules, get_target, get_activities
- biorxiv [unavailable]

Wrappers (delegate via `Wrapper`):
- nf-core/modules/fastqc — Quality control for FASTQ sequencing reads
- local/modules/sra-fastq-fetch — Download SRA/ENA FASTQ reads by accession

Skills (read via `read skill://<name>`):
- scanpy-qc — Single-cell RNA-seq QC, filtering and doublet checks

Specialists (delegate by agent name):
- ScientificAudit — Independent scientific auditor (project read-only, isolated scratch verification)
- Visualization — Publication-grade scientific plots (R/ggplot2)
</phi_capabilities>
```

**可见性边界与 Token 预算控制**：
- 每个条目严格限制 1 行（摘要截断 `<= 80` 字符），**绝不内联完整 JSON Schema**；
- Wrapper 列表按 `id` 字典序输出，上限 `MAX_INLINE_WRAPPERS = 40`；若用户安装了超过 40 个 Wrapper，前 40 个按确定性字典序展示，末尾追加 1 行 `(+N more installed wrappers; use capability_search(type="wrapper") to find them)`；
- 不可用/连接失败/处于 backoff 的已配置 MCP Server 通过 `[unavailable]` 显式展示，避免模型误以为未安装而反复走 `capability_install`；
- 整个 `<phi_capabilities>` 在典型用户配置下稳定控制在 **300–900 tokens** 内。

### 2.4 Tier 2：统一「自动发现 → 主动申请安装 → 受限自动激活」闭环

1. **统一覆盖「本地非目录已装 + 目录内（已装/未装）+ 可选外部源」**：
   - `capability_search({ query, type?, includeExternal?, limit? })` **并行查询**三类来源：
     1. **本地已安装/自定义能力**（项目级 Skill、用户自定义 Skill、本地自定义 Wrapper、手动配置的自定义 MCP 连接器）；
     2. **本地缓存目录与内置/团队目录**（标出 `installed` / `enabled` / `auth` 状态）；
     3. **官网目录（带 1.5–2s 短超时预算与熔断降级）**，绝不允许公网抖动拖慢本地已装能力检索。
   - **同名去重与 Shadowing 优先级（严格对齐运行时真相）**：
     - 当 `(type, id)` 在本地生效能力与目录条目同时出现时，**运行时实际生效的本地源决定展示的 `title` / `summary` / `installed` / `enabled` 状态**（例如项目级覆盖用户级/包目录的 Skill，确保 `capability_search` 与 `read("skill://<name>")` 一致）；
     - 若目录中存在对应官方条目，则补充其 `candidateId` 与安装/鉴权元数据（以支持启用或认证）；纯本地非目录条目返回只读 `installed: true, source: 'local', nextAction: enabled ? 'ready' : 'enable'`，禁止对其误触发远程下载。
   - **执行层严格遵循各能力原生协议（绝不重造轮子）**：发现或安装完成后，Skill 走原有渐进式加载（`read("skill://<name>")` + `skill_run`/脚本工具），Wrapper 走 `Wrapper` 专家子 Agent，Plugin 走其 Specialist/Skill，MCP 走一级原生 Function Calling；
   - 当官方目录与本地已装均无结果且 `includeExternal !== true` 时，返回 `canFindExternal: true`；若本地已命中 `ready` Skill 则 `canFindExternal: false`，避免诱发重复安装。
2. **安装后事务性自动激活（Zero-Gap Post-Install）**：
   - 用户批准 `capability_install(candidateId, reason)`（及可能的内联 MCP OAuth/API Key 认证）后：
     - **MCP**：连接新 Server → 通过控制器互斥队列刷新 → 在 `MAX_ACTIVE_NATIVE_MCP` 配额内自动激活新工具（超大 Server 提示按子集激活）→ 刷新 `<phi_capabilities>`；
     - **Plugin**：刷新 Agent/Skill/脚本工具 → 注册新 Specialist 委派工具 → 刷新 `<phi_capabilities>`；
     - **Wrapper**：仅刷新**一次**内存 Wrapper 目录快照 → `<phi_capabilities>` 立即出现新 Wrapper ID，并在返回回执中直接复用已刷新缓存附带精确 `wrapperId`（消除重复全盘扫描）；
     - **Skill**：刷新 `liveSkills` 与脚本工具 → 立即支持 `read skill://<name>` 与 `skill_run`。

### 2.5 处置 `xd://` 的边界策略

- **Phi 所有业务工具零 `xd://`**：不再将任何 Phi 自定义工具或 MCP 工具设为 `loadMode: 'discoverable'` 交给 `xd://` 传输（本地 In-Process 已达成，远端 SSH RPC 在 Phase 2F 彻底消除 `> 12` 的 `discoverable` 回退）。
- **保留最小上游兼容**：OMP 内部 Markdown Plan Review 模式仍依赖 `xd://propose`（见 `plan-review-mode.ts`）。因此在 Phase 2 中**不必强行关闭 OMP 内核的 `cfgToolsXdev`**，而是利用 OMP `isMountableUnderXdev` 的确定性规则（仅 `loadMode === 'discoverable'` 才进 `xd://`，`loadMode === 'essential'` 永远走顶层原生）实现零侵入平权升级：
  - 所有 Phi 业务与激活态 MCP 工具均为 `loadMode: 'essential'` → **100% 一级原生**；
  - 延迟态 MCP 工具暂不注册进 OMP 活跃工具集（保存在控制器延迟池），激活时直接以 `essential` 注册 → **永远不进 `xd://`**；
  - `xd://propose` 仅在进入 Markdown Plan Review 模式时生效，主系统提示词不再对普通模式塞入 `write xd://<name>` 教程。

### 2.6 MCP 与 Skills 的动态注入边界：保留原有底座 vs 切换新协议

| 维度 | 环节 | 原有机制 | 新方案决策 | 具体说明 |
|---|---|---|---|---|
| **Skills** | 文档按需加载 | OMP 原生 `read("skill://<name>")`（不截断）+ `resources.reload()` + `session.refreshSkills()` | **完全保留原有机制** | `read("skill://...")` 本身就是原生一级 `read` 原语的渐进式加载，无协议摩擦，直接复用。 |
| **Skills** | 目录展示 | OMP 基础 Prompt 与 `live-resource-prompt.ts` 两处重复输出 `<skills>` | **改为新方式（收口去重）** | 统一由 `<phi_capabilities>` 的 `Skills` 分组呈现，单源渲染、字节稳定。 |
| **Skills** | 附带脚本工具 | `buildScriptTools` 未声明 `loadMode`，被 OMP 静默降级进 `xd://` | **改为新方式（显式平权）** | `buildScriptTools` 显式声明 `loadMode: 'essential'`，直接成为顶层一级原生工具。 |
| **Skills** | 发现与搜索 | `capability_search` 只查目录，`find_skills` 藏在 `xd://` | **改为新方式（三源统一合并）** | 合并为 `capability_search({ query, type: 'skill', includeExternal })`，同时覆盖本地非目录 Skill + 目录 + 外部源。 |
| **MCP** | 底层连接/鉴权/环境租赁 | `mcp.desktop.*` Host IPC、`MCPManager`、`acquireEnvironmentLease`、OAuth / API Key、远端策略守卫 | **完全保留原有机制** | 连接生命周期、Stdio 托管环境、认证流和权限校验均保留不动。 |
| **MCP** | 工具暴露与生命周期 | Desktop 硬编码 `discoverable`；Leased 省略 `loadMode` 默认 `discoverable`；重连不覆盖旧闭包、断开残留幽灵工具 | **彻底改为新方式（收口至 `CapabilityActivationController`）** | 1) ≤12 全部 `essential` 直出；>12 延迟态留内存池不进 `xd://`；<br>2) 激活走 `capability_activate`（`exclusive`）+ 单队列原子提交 + `MAX_ACTIVE_NATIVE_MCP = 32` 保护；<br>3) Desktop MCP 使用间接代理句柄支持无缝 **Rebind** 与断线 **Retire**。 |

---

## 3. 代码执行效率设计（Efficiency Engineering）

本架构在追求“与 `read`/`write` 同级准确率”的同时，针对延迟、Token 成本与 CPU/I/O 开销做以下硬约束：

### 3.1 Prompt Cache 命中率最大化（前缀局部性 + 真实指纹缓存）

| 风险点 | 原有/初版实现的问题 | 修订后的确定性保障 |
|---|---|---|
| **每轮动态提示词抖动** | 原先每轮 `before_agent_start` 注入随用户消息变化的 `<phi_capability_hint>`，直接击穿前缀 Cache | 第一阶段已删除 `<phi_capability_hint>`；`<phi_capabilities>` 仅在会话能力集发生真实变更时更新 |
| **块序倒置击穿静态前缀** | 初版将 `<phi_capabilities>` 放在 `<context_files>` 之前，激活一个 MCP 会连带令后方大量 `AGENTS.md` 等静态上下文失效 | **按变更频率从低到高排布**：`<persona>` → `<context_files>` → `agentLeaderPrompt` → `<phi_capabilities>`（最易变放最尾，最小化前缀失效半径） |
| **顺序不稳定** | `Map` 插入顺序/并发连接返回顺序不同会导致同集合渲染出不同字节 | `<phi_capabilities>` 内所有分组与条目严格按 `localeCompare(..., 'en')` 字典序排序，**字节级确定性（Byte-Stable）** |
| **缓存键失准（静默脏缓存）** | 初版仅比对 `skillsCount`/`wrappersCount`/`content.length`，替换或等长修改内容时缓存永不失效 | 改用**单调版本号 + 轻量内容指纹（快速字符串哈希，如 FNV-1a）**作为缓存键，既保 O(1) 复用又 100% 无脏读 |
| **工具列表抖动 / 膨胀** | 频繁卸载击穿 Tool-Definition Cache；大 Server 全量灌入击穿注意力甜蜜区 | `capability_activate` 实行**单调追加 + `MAX_ACTIVE_NATIVE_MCP = 32` 软上限**（仅在真实断开时 Retire） |

### 3.2 热路径零磁盘 I/O 与按脏位提交

- **禁止在 `before_agent_start` 扫描磁盘**：会话级状态集中在 `SessionCapabilityState` 与 `CapabilityActivationController` 内存容器中；普通对话轮次命中内容指纹缓存直接复用已渲染字符串，耗时 **O(1)（< 0.05ms）**。
- **按脏位（Dirty Flag）提交注册屏障**：`commitPromotions` 区分 `desktopDirty` 与 `leasedDirty`，激活 Desktop MCP 时**绝不无条件触发** `refreshLeasedMcpTools`，避免多余的全量 OMP 工具重建。
- **安装后单次刷新缓存**：Wrapper 安装成功后仅由 `onInstalled` 刷新一次 `listWrapperCompositionCatalog()` 缓存，回执构造复用同一份缓存，消除单次安装中的重复全盘扫描。

### 3.3 检索算法真正接入缓存 BM25 + 中英文分词修复 + 并行短超时

- **数据驱动与索引真正接线**：
  - `phi-package.yaml` 与目录索引支持 `keywords` / `aliases` / `domain` / `tools`（向后兼容无该字段的旧包）；
  - `capability-service.ts` 按目录 `generation`（与本地能力指纹）缓存 `CapabilitySearchIndex`，**真正走倒排 BM25 + 精确别名加成**，而非停留在未接线的死代码。
- **分词修复（消除 O(N) 退化）**：
  - 英文/代码标识符（如 `nf-core/modules/fastqc`、`sra-fastq-fetch`）同时索引完整串与按 `/`, `-`, `_` 切分的子词；
  - 中文无空格短语同时索引领域短语与 **CJK 2-gram**，保证中文查询（如“差异表达”命中“差异表达分析”）稳定走 O(K) 倒排 postings 召回，不再因 miss 退化为全表扫描。
- **并行检索与官网短超时降级**：
  - `searchOfficial`、`loadRegistries`、`listLocalInstalledCapabilities` 通过 `Promise.all` 并行执行；
  - 对 `searchOfficial` 施加 **1.5–2s 超时预算**（超时即优雅降级并附带提示，不影响本地已装与缓存目录秒级返回）。

### 3.4 工具并发级别精确标注

- **并行只读（`shared` / 默认）**：`capability_search`、`inspect_dataset`、`env_diagnose`、`resource_search` — 纯只读无会话状态变更，允许同 turn 并行 batch 调用；
- **串行独占（`concurrency: 'exclusive'`）**：`capability_install` 与 **`capability_activate`** — 二者均会修改会话工具注册表与运行时能力状态机，必须独占串行执行，杜绝同 turn 并发写状态竞争。

---

## 4. 稳定性与安全边界设计（Stability & Safety）

### 4.1 事务性状态机与完整工具生命周期（Add / Rebind / Retire）

`CapabilityActivationController` 作为单会话内 MCP 工具与能力状态的唯一可信控制器，必须满足以下 4 条工程不变量：

```ts
interface CapabilityActivationController {
  readonly threshold: number // default 12
  readonly maxActiveNativeMcp: number // default 32
  getRevision(): number
  markChanged(): void
  /** 同步最新 MCP 工具池（串行互斥），支持 Rebind 与 Retire */
  syncDesktopMcp(handle: DesktopMcpHostTools | undefined, options?: SyncMcpOptions): Promise<SyncMcpResult>
  syncLeasedMcp(tools: readonly CustomTool[], options?: SyncMcpOptions): Promise<SyncMcpResult>
  /** 记录连接失败/超时/backoff 的 MCP Server 名称，供 L0 渲染 [unavailable] */
  setUnavailableMcpServers(servers: readonly string[]): void
  /** 串行原子提升延迟池工具（受 maxActiveNativeMcp 保护，失败自动回滚） */
  activate(request: { tools?: readonly string[]; servers?: readonly string[] }, signal?: AbortSignal): Promise<CapabilityActivationResult>
  promoteNewlyInstalled(toolNames: readonly string[], signal?: AbortSignal): Promise<CapabilityActivationResult>
  listMcpSummaries(): CapabilityMcpToolSummary[]
  listUnavailableMcpServers(): string[]
  /** Plan Mode 进出时的精确快照与恢复 */
  snapshotActivatedNames(): string[]
  restoreActivatedNames(names: readonly string[], signal?: AbortSignal): Promise<void>
  buildActivateTool(): PhiTool // concurrency: 'exclusive'
}
```

**原子性与生命周期保障**：
1. **单会话异步串行队列（Mutex）**：控制器内所有写操作（`syncDesktopMcp`、`syncLeasedMcp`、`activate`、`restoreActivatedNames`、`closeDesktopMcp`）进入同一 Promise 串行链，彻底消除并发激活与后台 `onToolsChanged` / `capability_install` 之间的 TOCTOU 竞争；
2. **两阶段提交 + 失败回滚**：`activate` / `sync*` 先在临时集合上计算目标状态，经 OMP `session.runToolRegistryMutation(...)` 屏障提交成功后再落盘 `activeNames` / `pinnedActiveNames` 并递增 `revision`；任意步骤被 `AbortSignal` 中止或抛错时，内存态自动回滚到提交前快照；
3. **Desktop MCP 间接代理句柄（Rebind）与下线摘除（Retire）**：
   - 注册给 OMP 的 Desktop MCP `execute` 不直接捕获一次性 `bindingId` 闭包，而是通过会话级间接代理动态派发至控制器当前 `desktopTools.get(name)`；当 Server 重连换新 `bindingId` 时，同名工具自动无缝切换到最新句柄，彻底根除旧闭包失效 Bug；
   - 当 Desktop MCP Server 被禁用或断开、某工具从最新目录消失时，控制器从 `activeNames`、`registeredDesktopNames` 及 `customTools` 中移除该工具，并通过 OMP 活跃工具同步将其下线（Retire），不留幽灵工具；
4. **单工具冲突隔离与降级回执**：任一工具因命名冲突被拒绝时仅隔离该工具写入 `skipped`，不炸毁会话；安装落盘成功但实时会话注册失败时返回 `{ ok: true, installed: true, requiresSessionRefresh: true }`。

### 4.2 安全、审批与只读隔离零回归

1. **工具审批不降级**：提升为一级原生后，MCP 工具保留 `approval: 'write'`，每次调用依然通过 `createBridgeToolApprovalExtension` 遵循项目 `ask` / `auto` 审批策略；`capability_install` 保留宿主强制用户确认弹窗（即使在 `auto` 模式下也必须显式批准）。
2. **Plan Mode 严格阻断与精确恢复**：
   - 将 **`capability_install` 与 `capability_activate` 显式加入 `BLOCKED_PLANNING_CUSTOM_TOOLS`**（[plan-mode.ts](file:///Users/dengxsh/Downloads/Work/App/Phi/src/main/agent/engine/phi-extension/lib/plan-mode.ts)），防止它们因 `approval: 'read'` 被 `filterReadOnlyPlanningToolNames` 误放行进入规划态或活跃计划只读态；
   - 进入规划态时只放行纯只读白名单（`read`, `glob`, `grep`, `find`, `inspect_dataset`, `capability_search`, `env_diagnose`, `resource_search`, `check_environment`, `propose_plan_steps`）；
   - `enterPlanReviewMode` 与退出恢复路径（[plan-review-mode.ts](file:///Users/dengxsh/Downloads/Work/App/Phi/src/main/agent/plan/plan-review-mode.ts)、[session-runtime.ts](file:///Users/dengxsh/Downloads/Work/App/Phi/src/main/agent/engine/in-process/session-runtime.ts)）真正调用 `controller.snapshotActivatedNames()` 与 `restoreActivatedNames()`，确保规划态期间即使发生 MCP 重连也能精确恢复原活跃原生 MCP 工具。
3. **受控角色差异化隔离（`PlanInspect` 纯只读 vs `ScientificAudit` 隔离可执行）**：
   - `PlanInspect` 维持严格纯只读工具箱（`['read', 'glob', 'grep', 'find', 'inspect_dataset']`）、`restrictToolNames: true`、`enableMCP: false`、`noSkills: true`；
   - `ScientificAudit` 升级为 **「原项目只读 + 隔离审计暂存区可写可执行」**（详细分层边界见 §4.3）。
4. **单 MCP Server 故障可见与隔离**：
   - 某 MCP Server 启动失败、超时或处于 backoff 时，记录到控制器 `unavailableMcpServers`，在 `<phi_capabilities>` 中标为 `- <server> [unavailable]`，不阻塞其他正常 Server 与主会话启动。

### 4.3 `ScientificAudit` 隔离可执行验证边界（诚实分级 + 防泄漏）

为使 `ScientificAudit` 能够编写 Python/R 验证脚本重算统计量、核查 `.h5ad`/`.rds`/`.bam`/`.parquet` 等二进制文件，同时诚实界定确定性安全边界与资源回收：

1. **工具集与环境继承**：
   - 开放 `read`, `glob`, `grep`, `find`, `inspect_dataset`, `write`, `edit`, `bash`，仍保持 `enableMCP: false`、`noSkills: true`、不可再委派子 Agent；
   - 继承父会话只读 `environmentBinding`，保证验证脚本与主分析使用一致的 Python / R / Conda / Wrapper 依赖。
2. **分层防篡改机制（诚实区分硬围栏与执行层防护）**：
   - **第一层：`write` / `edit` 硬路径围栏（100% 确定性拦截）**：在 `tool_call` 守卫中对目标路径做规范化与深度 `realpathSync` 校验（防符号链接逃逸，拒绝 `xd://` 等内部 URL），**只允许写入 `auditScratchDir` 内部**，任何指向项目目录或暂存区外的写入一律阻断；
   - **第二层：`bash` 执行环境隔离与意外污染抑制**：
     - 注入 `PHI_AUDIT_SCRATCH_DIR=<auditScratchDir>`、同时默认将 `TMPDIR` / `TEMP` / `TMP` 指向 `auditScratchDir` 并设置 `PYTHONDONTWRITEBYTECODE=1`，防止 Python `__pycache__` 或临时库文件无意落进项目仓库；
     - `bash` 调用仍遵循父会话既有审批策略（`ask` / `auto`），提示词强制要求所有输出重定向与脚本落地到 `$PHI_AUDIT_SCRATCH_DIR`。
   - **第三层：审前/审后工作区脏写检测（事后确定性兜底）**：
     - 在无 OS 级只读沙箱（如 macOS/Windows 通用本地环境）的约束下，对 `bash` 不做“100% 不可绕过”的虚假承诺；
     - 改为在 `ScientificAudit` 运行前后对项目工作区做轻量级变更检测（如 `git status --porcelain` 或关键目录顶层快照比对），一旦检测到审计期间出现意外新增/修改的项目文件，立即在审计结果与诊断日志中显式标红告警（`auditWorkspaceDrift`）。
3. **独立暂存区路径与磁盘回收策略（防止 `/tmp` 泄漏）**：
   - 本地会话：`auditScratchDir` 置于 `<os.tmpdir()>/phi-audit-runs/<agentRunId>`（绝不在项目目录创建 `.phi/`）；
   - 远程 SSH 会话：须在远端执行环境内创建 `/tmp/phi-audit-runs/<agentRunId>`，**不得直接复用本地宿主 `node:fs` 路径**；
   - **生命周期回收**：每次创建新审计暂存目录时异步清理 `phi-audit-runs/` 下超过 **24 小时** 的过期目录，并限制总目录保留数量上限（如最近 50 次），避免组学大中间文件持续撑爆临时盘。

### 4.4 本地（In-Process）与远程（SSH RPC）同构现状与目标

| 环节 | 本地会话（In-Process） | 远程会话（SSH RPC）现状 | 远程会话目标（Phase 2F 补齐） |
|---|---|---|---|
| **L0 `<phi_capabilities>`** | `live-resource-prompt.ts` 全量渲染（MCP / Wrappers / Skills / Specialists / Unavailable） | ✅ `rpc-prompt.ts` 已渲染完整 `<phi_capabilities>`（active `[native]` + `hiddenTools` `[activate]` + `policy.capabilities` 中的 Wrappers / Skills / Specialists / `[unavailable]`） | 已与本地字节格式完全一致 |
| **小规模 MCP 直出（≤12）** | `desktop-mcp-host-tools.ts` / `leasedMcp` 直接 `essential` | ✅ `desktop-mcp-adapter.ts` 全部工具声明 `loadMode: 'essential'` | 已消除所有 `discoverable` / `xd://` 回退 |
| **大规模 MCP 激活（>12）** | `capability_activate`（`exclusive`）+ 延迟内存池（零 `xd://`） | ✅ `rpc-capability-activation.ts` + `rpc-execution-authority.ts` + `rpc-entry.ts` 在不改变 `roster.hash` 的前提下仅提升已签名 `hiddenTools` 内的 `mcp__*` 工具 | 已达成零 `xd://` 与受限单调原生激活 |
| **安全边界** | `createBridgeToolApprovalExtension` + Plan Mode 阻断 | ✅ `rpc-execution-authority` + `rpc-tool-approval` + `rpcPlanningToolDecision` 强阻断 `capability_install` / `capability_activate` | 已与本地 Plan Mode 权限完全对齐 |

---

## 5. 分阶段实施计划与验收标准

### 实施进度总表

| 阶段 | 优先级 | 目标 | 状态 | 核心验收 |
|---|---|---|---|---|
| **Phase 2A** | 基础 | 核心原语平权（含 `buildScriptTools`）+ `find_skills` 合并 | ✅ 已完成 | 核心科研/环境/发现/Skill 脚本原语均为 `essential`，零隐式 `xd://` 降级 |
| **Phase 2B** | 基础 | 统一 `<phi_capabilities>` + MCP（Desktop & Leased）平权直出与 `capability_activate` | ✅ 已完成 | ≤12 直出、>12 单调懒激活、安装后自动提升、5 轮字节稳定 |
| **Phase 2C** | 基础 | manifest 检索字段扩展 + BM25 索引原型 + 远端 ≤12 MCP 直出 | ✅ 已完成 | manifest 支持 `keywords`/`aliases`/`tools`/`domain`；远端 MCP ≤12 直出 |
| **Phase 2D** | 基础 | `ScientificAudit` 隔离可执行验证边界初版 | ✅ 已完成 | 暂存区 `write`/`edit` 硬围栏 + 继承父环境 + 符号链接逃逸阻断 |
| **Phase 2E-1** | **P0** | **稳定性、并发原子性与安全边界加固** | ✅ 已完成 | 控制器串行队列+回滚+`exclusive`；真实 OMP `mcp__<server>_<tool>` 解析；Plan Mode 阻断 `install`/`activate` 并接通快照恢复与后台同步门控；Desktop MCP 间接句柄 Rebind（含 Schema 更新）/Retire（含 OMP 重启激活）；`project-boundary` 放行 `auditScratchDir` + 审计 `TMPDIR`/脏写透传/异步 TTL 回收 |
| **Phase 2E-2** | **P1** | **本地非目录能力并入 `capability_search` + 检索与缓存效率加固** | ✅ 已完成 | 本地非目录 Skill/Wrapper/MCP 统一命中（真实 `cwd` 透传 + 运行时 Shadowing + Wrapper `packageId` 去重 + MCP 富描述保护）；并行检索+官网 2s 超时；修复中文 2-gram 与版本后缀分词的缓存 BM25；`<phi_capabilities>` 尾置 + FNV-1a 内容指纹 + 过滤 `PlanStep`/`PlanInspect`；按脏位刷新 + 激活上限 + `[unavailable]` |
| **Phase 2F** | **P2** | **远端 SSH RPC 完整同构 + 轻量可观测性** | ✅ 已完成 | 消除 `desktop-mcp-adapter` `discoverable` 回退；远端签名范围内 `capability_activate` 与完整 `<phi_capabilities>` + Plan Mode 阻断 + Remote Kernel 审计暂存区同构；§6.2 四类无阻塞 O(1) 诊断采集全链路落地 |

---

### Phase 2A–2D（✅ 已完成基础实现）
- 已完成改动与验证记录（286/286 测试通过，0 TS 错误，引擎边界检查通过）：
  - **2A**：`tool-registry.ts`、`inspect-dataset.ts`、`env-diagnose-tool.ts`、`env-build-tool.ts`、`env-setup-wsl-tool.ts`、`resource-tools.ts`、`skill-tools.ts`（`buildScriptTools`）、`learn-tool.ts`、`palettes/tools.ts`、`library-tools.ts` 全部显式 `essential`；`capability-tools.ts` 合并 `find_skills` 为 `includeExternal`。
  - **2B**：新增 `capabilities-block.ts` 与 `capability-activation.ts`；Desktop 与 Leased MCP 统一接入控制器；`live-resource-prompt.ts` 输出 `<phi_capabilities>` 并去重 `<skills>`；`phi-main-system-prompt.ts` 移除普通模式 `write xd://` 教程。
  - **2C**：`manifest.ts` 扩展检索元数据、`capability-matcher.ts` 实现 `createCapabilitySearchIndex`/`searchCapabilityIndex`；`desktop-mcp-adapter.ts` ≤12 直出、`rpc-prompt.ts` 输出已激活 MCP 块。
  - **2D**：新增 `audit-scratch-guard.ts`；`tool-resolution.ts` 区分 `PlanInspect` 与 `ScientificAudit`；`subagents.ts` 继承父只读环境并挂载守卫；更新 `resources/agents/ScientificAudit.md`。

---

### Phase 2E-1（P0）：稳定性、并发原子性与安全边界加固（✅ 已完成）
- **目标**：在扩展统一检索之前，彻底消除评审发现的 4 类 P0 稳定性与安全缺陷。
- **改动文件**：
  1. `src/main/agent/engine/in-process/capability-activation.ts`：
     - 引入单会话 Promise 串行互斥队列，保护 `syncDesktopMcp` / `syncLeasedMcp` / `activate` / `restoreActivatedNames` / `closeDesktopMcp`；
     - `activate` / `sync*` 改为两阶段提交，提交失败或被取消时原子回滚内存状态；
     - `buildActivateTool()` 显式标注 `concurrency: 'exclusive'`；
     - 引入 `MAX_ACTIVE_NATIVE_MCP = 32` 软上限与 `deferredDueToCap` 回执字段；
     - `commitPromotions` 按 `desktopDirty` / `leasedDirty` 脏位触发刷新，消除多余 `refreshLeasedMcpTools`。
  2. `src/main/agent/engine/in-process/capability-refresh.ts`、`session-creation.ts`、`session-capability-refresh.ts`：
     - Desktop MCP 注册改用会话级间接代理句柄（Rebind），重连后自动路由到最新 `bindingId`；
     - 支持禁用/断开时从 OMP 活跃工具集与 `customTools` 真正摘除（Retire），消除幽灵工具与数组泄漏。
  3. `src/main/agent/engine/phi-extension/lib/plan-mode.ts`、`src/main/agent/plan/plan-review-mode.ts`、`src/main/agent/engine/in-process/session-runtime.ts`：
     - 将 `capability_install`、`capability_activate` 加入 `BLOCKED_PLANNING_CUSTOM_TOOLS`，防止在 Plan Mode / 活跃计划只读态中被误放行；
     - 进出 Plan Mode 时真正调用 `capabilityController.snapshotActivatedNames()` 与 `restoreActivatedNames()`。
  4. `src/main/agent/engine/in-process/audit-scratch-guard.ts` & `subagents.ts`：
     - 向 `ScientificAudit` 注入 `TMPDIR` / `TEMP` / `TMP`（指向 `auditScratchDir`）与 `PYTHONDONTWRITEBYTECODE=1`；
     - 增加 `phi-audit-runs/` 过期目录自动清理（TTL 24h + 数量上限 50）；
     - 在 `ScientificAudit` 结束时执行轻量工作区脏写检测，发现意外改动则记录告警并附加到审计元数据。
- **验收**：
  - 并发调用 2 次 `capability_activate` + 后台 `syncLeasedMcp` 无竞态；注入注册异常时内存态完整回滚；
  - Plan Mode 下调用 `capability_install` 与 `capability_activate` 100% 被阻断，退出 Plan Mode 后原活跃 MCP 精确恢复；
  - Desktop MCP 重连新 `bindingId` 后同名工具调到新处理函数，禁用某工具后从活跃列表彻底消失；
  - `ScientificAudit` 的过期暂存目录自动回收，且 `bash` 默认临时文件不再落进项目目录。

---

### Phase 2E-2（P1）：本地非目录能力并入 `capability_search` + 检索与缓存效率加固（✅ 已完成）
- **目标**：补齐“所有已装/未装能力统一由 `capability_search` 发现、执行严格沿用各能力原生协议”的最后一块拼图，并兑现 Prompt Cache 与检索延迟优化。
- **改动文件**：
  1. `src/main/agent/packages/capability-service.ts` & `capability-service-types.ts` & 宿主接线层（`app-capability-wiring.ts`）：
     - 新增可选依赖 `listLocalInstalledCapabilities`（只读、轻量缓存枚举项目/用户自定义 Skill、本地自定义 Wrapper、手动配置自定义 MCP）；
     - 合并策略遵循**运行时 Shadowing 优先级**（本地生效源决定展示描述与 `installed`/`enabled` 状态，目录源补充 `candidateId` 与安装/鉴权信息）；纯本地非目录项返回 `source: 'local', nextAction: enabled ? 'ready' : 'enable'`，且对本地 `ready` 项调用 `capability_install` 优雅返回已就绪而不触发远程下载；
     - 本地命中 `ready` Skill 时 `canFindExternal = false`；
     - `searchOfficial`、`loadRegistries`、`listLocalInstalledCapabilities` 改为 `Promise.all` 并行执行，对 `searchOfficial` 施加 1.5–2s 超时降级。
  2. `src/main/agent/packages/capability-matcher.ts` & `capability-service.ts`：
     - 修复 `indexTokensForEntry` 的中文 2-gram 与英文连字符/下划线/斜杠子词切分；
     - 在 `capability-service.ts` 按目录 `generation` 缓存 `CapabilitySearchIndex` 并真正接入线上检索排序。
  3. `src/main/agent/engine/in-process/live-resource-prompt.ts`、`mcp-runtime.ts`、`session-creation.ts`：
     - `liveResourceBlock` 重排为 `<persona>` → `<context_files>` → `agentLeaderPrompt` → `<phi_capabilities>`（最大化 KV Cache 前缀命中）；
     - 缓存键改用内容指纹哈希（替代 `count`/`length`），消除静默脏缓存；
     - 将连接失败/backoff 的 MCP Server 列表接入 `capabilityController.setUnavailableMcpServers(...)` 并在 `<phi_capabilities>` 渲染 `[unavailable]`。
  4. `src/main/agent/packages/capability-tools.ts`：
     - `enrichInstalledWrapperReceipt` 复用 `onInstalled` 已刷新的 Wrapper 缓存，消除重复 `resetWrapperCompositionCatalogCache()` 全盘扫描。
- **验收**：
  - 安装 >40 个 Wrapper（L0 折叠后）或自定义/项目级 Skill、手动配置自定义 MCP 时，`capability_search` 均可在官网断网/慢网下毫秒级命中并返回精确 `id` 与 `nextAction: 'ready'`；
  - 项目级同名 Skill 覆盖官方包 Skill 时，`capability_search` 返回项目级描述而非旧目录描述；
  - 修改 `SKILL.md` 描述或等长修改 `AGENTS.md` 后下一轮 `<phi_live_resource_snapshot>` 立即更新；激活 MCP 工具时 `<context_files>` 前缀字节 100% 不变；
  - 全部调用方式 100% 沿用原生协议（Skill 走 `read("skill://<name>")`，Wrapper 走 `Wrapper`，MCP 走原生调用）。

---

### Phase 2F（P2）：远端 SSH RPC 完整同构与轻量可观测性（✅ 已完成）
- **目标**：补齐远程 SSH 会话的能力平权与视图一致性，并建立 §6 量化指标的实测采集闭环。
- **改动文件**：
  1. `src/main/agent/engine/rpc/desktop-mcp-adapter.ts`、`rpc-execution-authority.ts`、`src/main/agent/engine/phi-extension/extensions/rpc-prompt.ts`：
     - 消除远端 MCP >12 时回退 `loadMode: 'discoverable'`（`xd://`）的逻辑，统一改为延迟池 + 预签名 `roster` 校验的远端 `capability_activate`；
     - `rpc-prompt.ts` 渲染完整的 `<phi_capabilities>`（MCP `[native]`/`[activate]`/`[unavailable]` + Wrappers + Skills + Specialists），与本地格式字节一致；
     - 远端 `ScientificAudit` 暂存目录在远端执行侧创建并纳入清理。
  2. 轻量级无阻塞可观测性记录（会话诊断日志/事件，不阻塞热路径，不写项目仓库）：
     - 记录 `capabilityPromptRenderMs`、`capabilityPromptCacheHit`、`activeNativeMcpCount`、`deferredMcpCount`、`capabilitySearchLatencyMs`、`officialCatalogFallback`、`auditWorkspaceDrift`。
- **验收**：
  - 远端 SSH 会话接入 >12 MCP 时零 `xd://` 暴露，且仅允许激活预签名 `roster` 内的授权工具；
  - 内部 beta 诊断日志可直接输出 §6 全部量化指标的实测值。

---

## 6. 量化验收指标与可观测性

### 6.1 量化验收标准

| 指标 | 现状痛点 | 目标标准（诚实可度量） |
|---|---|---|
| MCP / Skill 脚本工具首次调用协议错误率 | 依赖 `read xd://` + `write xd://` 双重 JSON 转义（含漏设 `loadMode` 的静默降级） | 与 `read`/`write` 同级原生 Function Calling，协议类错误降为 **0** |
| 已安装能力发现开销 | Wrapper 盲派子 Agent 消耗 1 轮子会话；本地非目录能力搜不到；公网抖动拖慢本地检索 | L0 `<phi_capabilities>` **0 轮额外开销**；`capability_search` 本地/缓存命中 **< 5ms**（官网超时 1.5–2s 独立降级） |
| 每轮前处理与渲染延迟 | 原先每轮 600 行正则预路由 + 动态注入击穿 Cache | 命中内容指纹缓存 **< 0.1ms**；`capability_activate` 不击穿 `<context_files>` 静态前缀 |
| 大 MCP 场景 Schema Token 占用 | 全量铺平 100 工具 ≈ 20K tokens/turn，整 Server 激活可能击穿甜蜜区 | 初始 **< 1K tokens**；单调按需加载且受 **`MAX_ACTIVE_NATIVE_MCP = 32`** 保护 |
| `ScientificAudit` 验算与防篡改能力 | 1s 同步误杀 + 纯纸面审稿无法跑代码验算 | 同步误杀率 **0%**；`write`/`edit` 硬路径围栏拦截率 **100%**；`bash` 通过 `TMPDIR`/`PYTHONDONTWRITEBYTECODE` 抑制污染 + 审后工作区脏写检测 **100% 检出**；暂存区 24h 自动回收 |

### 6.2 轻量级可观测性字段（Phase 2F 落地）

为避免指标停留在纸面，所有关键节点输出轻量结构化诊断字段（仅写入 Phi 会话日志/内存统计，零网络与零项目目录写入）：

- **Prompt 渲染**：`{ revision, cacheHit, renderMs, capabilitiesChars, activeMcpCount, deferredMcpCount, unavailableMcpCount }`
- **能力激活/同步**：`{ op: 'activate' | 'syncDesktop' | 'syncLeased', activatedCount, deferredDueToCapCount, skippedCount, rolledBack }`
- **统一检索**：`{ queryLen, type, totalMs, localHitCount, catalogHitCount, officialTimedOut, usedBm25Index }`
- **科学审计边界**：`{ agentRunId, writeEditBlockedCount, scratchDir, workspaceDriftDetected }`
