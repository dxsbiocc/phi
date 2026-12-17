# Phi 能力路由与注入设计 v6

**状态**　已落地并完成真实目录与请求边界验收（2026-12-17），取代早期草案。本文规定目标架构、正式查询契约与实测基线（§2 为改造前基线，§7.5 为改造后真实目录实测结果）。

**适用范围**　本地 Main（macOS / Linux / Windows 原生 / Windows WSL2）、SSH RPC Main、PlanStep、Wrapper 专家、General 与领域插件 Agent。沿用[能力路由与环境一致性设计](capability-routing-and-env-parity.zh-CN.md)的权限、方法约束、执行证据、科学审计和回滚规则，遵守[内测路线图](../roadmap/internal-beta-implementation.md)的主机与平台边界。

## 1. 决策摘要

**目录决定候选属于哪种类型，用户的交付目标决定本次应找哪种能力，执行环境决定当前会话实际可见与可调用的投影。** v6 将 v5 的能力发现、提示词构建与运行态路由收敛为清晰的三层架构，并完整保留 **Wrapper 专家架构** 作为契约适配、执行与排障的默认承载层。

| 架构层           | 职责边界                                                                   | 变更频率                         |
| ---------------- | -------------------------------------------------------------------------- | -------------------------------- |
| Markdown 规则层  | 维护稳定的角色定位、路由原则、委派协议、科学工作流与环境行为规范           | 随产品规范演进，新增能力无需修改 |
| Capability Index | 维护统一的轻量级能力元数据缓存，服务于 L0 清单、主动搜索与本轮动态推荐     | 随目录代数、安装变更与项目切换   |
| Runtime 执行层   | 计算会话级可用性、按执行环境裁剪注入、按需加载完整正文/契约并管理执行/凭据 | 每会话 / 每轮实时求值            |

在这三层之下，能力仍按交付粒度分为四类：

| 能力                     |     当前数量 | 决策依据                                       | 默认展示                                          |
| ------------------------ | -----------: | ---------------------------------------------- | ------------------------------------------------- |
| 插件、独立 Skill、MCP    | 24 + 21 + 31 | 领域、任务边界、当前角色、平台/主机兼容性      | Main 常驻按类型与状态分组的一行用途，详情按需加载 |
| `module` 单项能力        |        2,076 | 主工具家族、操作或模式                         | 按需查询。已知操作时直达对应模块                  |
| `subworkflow` 阶段性流程 |          127 | 已有输入、缺少的产物、必经步骤、允许的额外工作 | 按阶段检索，候选写明与相邻方案的差异              |
| `workflow` 完整流程      |           13 | 明确流程名、领域、起点与终点                   | 兼容环境常驻紧凑目录，不支持环境整组省略          |

这里的“单项”指面向调用者的一份操作契约。一个模块也可能调用多个程序，一个子流程也可能只暴露一个动作。工具个数、关键词数和命令行数都不能代替类型或交付范围。

v6 继承 v5 的分型检索、阶段消歧、差异摘要与配对评测体系，确立五项核心修订：

1. **统一轻量级能力索引缓存（Capability Index）**：将分散在预路由快照、搜索索引和提示词渲染中的元数据收敛为单一逻辑索引（落盘于 `<agentDir>/cache/capabilities/`，默认 `~/.phi/cache/capabilities/`），静动态状态严格分离。
2. **系统提示词 Markdown 模块化与去重**：将 `phi-main-system-prompt.ts` 中硬编码的规则拆分为可组合的 Markdown 模块；消除 `<phi_agents>` 与 `<phi_capabilities>` 的专家重复注入，MCP 在 L0 收敛为服务器级用途摘要，新增能力无需手改 Main 提示词。
3. **按执行环境动态注入**：由 Runtime 根据 OS 平台、执行主机（本地 / WSL2 / SSH）、项目过滤、启用权限和 MCP 连接/认证状态做投影；Windows 原生不支持 Wrapper 时整组省略 `[Workflows]` 与相关路由规则，SSH 遵循协议边界传输轻量投影。
4. **保留 Wrapper 专家架构**：Wrapper 专家继续承担契约核验、输入映射、作业提交、排障与回退职责；不以“Main 直调”替代 Wrapper 专家，任何执行路径演进仍按独立实验门控。
5. **区分存储节省与提示词节省**：索引精简可减少约 90% 的目录元数据体积并避免每轮磁盘重扫，但真正降低上下文占用取决于发送给模型的序列化载荷（L0 精简 + 去重 + 延迟工具 schema），两者独立测量验收。

## 2. 当前实现与证据边界

### 2.1 现有三套分散缓存与提示词重复

复核代码 `6d3a2e3f`，当前 Phi 已具备能力缓存基础，但存在数据源分散、重复构建与提示词冗余：

| 机制               | 当前实现                                                                                       | 现状与问题                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 能力目录快照       | [capability-prerouter.ts](../../src/main/agent/engine/in-process/capability-prerouter.ts#L294) | 按 `generation` 缓存官方 registry 解析结果，但每次调用仍重扫本地已安装 Wrapper 与 Plugin 目录                                                          |
| 搜索索引缓存       | [capability-service.ts](../../src/main/agent/packages/capability-service.ts#L122)              | 按 `type` 分别维护 `registryIndexCache` 与 `localIndexCache` 两份内存 BM25 索引，与预路由快照各自独立                                                  |
| 系统提示词渲染缓存 | [live-resource-prompt.ts](../../src/main/agent/engine/in-process/live-resource-prompt.ts#L596) | 缓存 `<phi_live_resource_snapshot>` 文本，但同时拼接 `<phi_agents>` 与 `<phi_capabilities>`；每轮 `dynamicDiscovery` 仍重建 `CatalogCapabilityEntry[]` |

当前提示词中已核实的重复与膨胀点：

- **专家重复注入**：[live-resource-prompt.ts](../../src/main/agent/engine/in-process/live-resource-prompt.ts#L285-L311) 同时输出 `buildAgentLeaderPrompt`（`<phi_agents>` 列表）和 `renderCapabilitiesBlock`（`<phi_capabilities>` 中的 `Specialists` 段），同一批专家名称与描述出现两次。
- **MCP 逐工具枚举**：[capabilities-block.ts](../../src/main/agent/engine/phi-extension/lib/capabilities-block.ts#L107-L169) 在 L0 清单中按服务器枚举全部具体工具名（`- server [native]: tool1, tool2, ...`），在工具较多时显著占用常驻上下文。
- **硬编码 TypeScript 提示词**：[phi-main-system-prompt.ts](../../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt.ts) 约 568 行，通过字符串模板拼接核心角色、工作流与工具分支，规则演进与环境裁剪耦合在代码中。
- **SSH RPC 侧缺少缓存与严格上限**：[rpc-prompt.ts](../../src/main/agent/engine/phi-extension/extensions/rpc-prompt.ts) 每轮 `before_agent_start` 重新构造远端目录条目；[rpc-prompt-policy.ts](../../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy.ts) 强制 `RPC_PROMPT_POLICY_MAX_BYTES = 512 KB` 且 `catalogPackages <= 256`，天然不能直传全部 2,292 条原始目录。

### 2.2 目录分型与元数据精简实测

复核代码 `6d3a2e3f` 和本机官方缓存（生成时间 `2026-12-15T22:15:06.069Z`，`index.json` SHA-256 为 `e01c193929c22e12d7576255ec20b5c2d764ad9c12967328ad505f72846a1bf1`），共 2,292 个包，其中 76 个领域包（24 Plugin + 21 Skill + 31 MCP）和 2,216 个 Wrapper（2,076 module + 127 subworkflow + 13 workflow）。2,216 个 Wrapper 的 `category` 均与 ID 类型前缀一致，[构建器](../../scripts/packages/build-registry.ts#L178-L195)已写入 `modules / subworkflows / workflows`，但当前快照仍缺结构化 `tools`、操作和阶段字段。

对本机 76 个 Plugin、Skill、MCP 包的 registry 数据做轻量裁剪统计：

| 保存内容                         | JSON 大小 | 相对完整条目 |
| -------------------------------- | --------: | -----------: |
| 完整 registry 条目               | 102,771 B |       100.0% |
| 仅保留类型、ID、标题、版本、描述 |  22,623 B |        22.0% |
| 类型、ID、版本、65 字符摘要      |  10,133 B |         9.9% |

精简后目录元数据体积减少约 90%。需注意：这是**本地索引/传输体积**的对比；实际发送到模型的提示词 token 节省量（含去重、分组渲染、工具 schema 剥离）需按 §5.4 与 §7.3 单独测量。

### 2.3 目录自检与当前双入口差异

| 以完整 ID 词元查询 | module | subworkflow | workflow | 检索含义                                                |
| ------------------ | -----: | ----------: | -------: | ------------------------------------------------------- |
| `samtools`         |     33 |           7 |        0 | 40 个词面命中中有 7 个组合流程，不能列成 40 个子命令    |
| `fastqc`           |      1 |           3 |        0 | 点名工具时优先独立模块，包含它的流程需另有阶段证据      |
| `star`             |      5 |           2 |        0 | 5 个模块中含 1 个本地模块，不能用来源或同名推断可替代性 |
| `sort`             |     11 |           2 |        0 | 操作词跨多个家族，单独命中不能确定工具                  |

2,033 个 nf-core 模块去掉 `module-nf-core-` 后，1,645 个恰好两段、387 个单段、1 个含更多连字符。用两段构造 `a b` 在 2,216 条 Wrapper 中运行当前[离线统一排序](../../src/main/agent/packages/capability-search-selection.ts#L106-L206)（关官网加权、不叠加安装项），原 ID 在首位 1,598 条、前 8 共 1,644 条；只查 `a` 时前 8 仅 1,391 条；两段唯一命中 1,639 条，仍有 6 组冲突。该数据仅作结构自检，不代表真实任务成功率。

在隔离本地 Main 默认选项下的双入口对照（模拟模型首轮调用 `capability_search(type=wrapper, limit=8)`）：

| 输入                               | 自动候选首项                | 主动搜索首项                     |
| ---------------------------------- | --------------------------- | -------------------------------- |
| `samtools sort`                    | 单模块 `samtools-sort`      | 子流程 `bam-sort-stats-samtools` |
| `fastqc`                           | 带剪切的子流程              | 带剪切的子流程                   |
| `samtols sort`（拼写错误）         | `pairtools-sort`            | `bcftools-sort`                  |
| `对10x单细胞fastq做上游比对和定量` | `workflow-nf-core-scrnaseq` | SRA 下载子流程                   |

现状暴露三个核心问题：自动发现与主动搜索排序口径不一致；[已安装 Wrapper 搜索](../../src/main/agent/wrappers/composition/search.ts#L89-L129)将纯中文视为空查询；[本轮候选](../../src/main/agent/engine/phi-extension/lib/capability-discovery.ts#L891-L958)本身不带 `summary`，依赖额外隐藏消息补齐。

## 3. 统一轻量级能力索引（Capability Index）

### 3.1 缓存落盘布局与单一事实源

统一索引位于 `<agentDir>/cache/capabilities/`（通过 `getPhiAgentDir()` 解析，尊重 `PI_CODING_AGENT_DIR`，默认 `~/.phi/cache/capabilities/`），与现有 `<agentDir>/cache/registries/` 并列：

```text
<agentDir>/cache/capabilities/
├── metadata.json          # 索引 schema 版本、来源代数指纹、更新时间、构建状态(complete/incomplete)
└── index.json             # 精简能力元数据条目集合（静态/准静态信息，不含密钥与会话态）
```

**原子写入与复用原则**：

- 沿用 [official-website-cache.ts](../../src/main/agent/packages/official-website-cache.ts) 的临时文件 + 原子 `rename` 写盘语义（先写 `index.<uuid>.tmp` 与 `metadata.<uuid>.tmp`，校验后原子替换），防止进程异常退出导致索引半截损坏。
- 逻辑上统一为一个 `CapabilityIndexStore`，底层继续复用已有官方 registry 缓存、本地安装包清单和项目配置解析，不引入平行数据源。
- 原有的 `capability-prerouter.ts` 快照、`capability-service.ts` 搜索索引与 `live-resource-prompt.ts` 提示词渲染块全部转为 `CapabilityIndexStore` 的**派生只读视图**，共享同一 `indexGeneration` 代数。

### 3.2 索引条目结构与类型契约

轻量索引只保存路由、发现、兼容性过滤和按需加载定位所需的最小元数据。按能力类型示例：

```json
// Plugin
{
  "id": "single-cell",
  "type": "plugin",
  "name": "SingleCell",
  "summary": "Single-cell RNA-seq analysis and annotation",
  "entry": "SingleCell",
  "source": "official_package",
  "version": "1.2.0",
  "platforms": ["darwin", "linux", "win32"],
  "executionLocality": "worker_local",
  "aliases": ["scrna", "seurat", "scanpy", "单细胞"]
}

// Skill
{
  "id": "literature-review",
  "type": "skill",
  "summary": "Systematic literature search and synthesis",
  "source": "official_package",
  "version": "1.0.0",
  "platforms": ["darwin", "linux", "win32"],
  "executionLocality": "worker_local",
  "attachTo": ["main"],
  "aliases": ["文献综述", "pubmed review"]
}

// MCP
{
  "id": "pubmed",
  "type": "mcp",
  "summary": "Search biomedical literature and retrieve citations",
  "source": "official_package",
  "version": "1.1.0",
  "platforms": ["darwin", "linux", "win32"],
  "executionLocality": "desktop_remote_safe",
  "authRequired": false,
  "aliases": ["ncbi", "medline", "文献检索"]
}

// Workflow（wrapperKind = "workflow"）
{
  "id": "workflow-nf-core-rna-seq",
  "type": "wrapper",
  "wrapperKind": "workflow",
  "name": "nf-core/rnaseq",
  "summary": "RNA-seq quantification and quality control",
  "source": "official_package",
  "version": "3.14.0",
  "platforms": ["darwin", "linux"],
  "executionLocality": "target_bound",
  "aliases": ["rnaseq", "nf-core/rnaseq", "转录组"]
}
```

**类型、身份与 Wrapper 子类约定**：

- Wrapper 继续使用 `type = "wrapper"`，通过 `wrapperKind` 区分 `module | subworkflow | workflow`。构建时从源组件类型取得，读取已发布目录按 `category` 映射；缺失或冲突时记诊断，仅允许按身份查详情，核实前不主动推荐。
- 分开保存 `source`、包 ID、版本、可执行规范运行 ID（`wrapperId` / `entry`）和安装用 `candidateId`。家族 ID 仅用于浏览和限定搜索；仅当发起安装审批时，才按[套件解析](../../src/main/agent/packages/wrapper-suite-resolution.ts#L40-L107)展示并安装官方权威套件成员（浏览器/搜索阶段不隐式授权安装整族）。
- 按 `source + canonicalId + version` 合并目录与本地安装状态，保留同名异源和跨类型候选。任何局部目录缺失或快照超限必须在 `metadata.json` 标记 `incomplete`，允许主动重查。

**各子类扩展路由字段（仅存索引，不直接倾倒到 L0 提示词）**：

| 对象        | 索引内额外路由字段                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| 领域能力    | `useWhen / avoidWhen`（各至多 3 条，关键边界写入短摘要）、`attachTo`、安装包与可委派 Agent 映射                         |
| module      | `familyId`、`primaryTool`、可执行别名、可空 `operation`、操作别名、可验证模式标志                                       |
| subworkflow | `stage`、可接受输入状态、保证产物、条件产物、`requiredSteps`、`optionalSteps`、`includedTools`、额外成本/副作用、独立性 |
| workflow    | 规范流程名与别名、领域、允许起点、覆盖终点、必需输入与关键排除条件                                                      |

`tools` 保留为兼容字段，仅建立“被包含”关系；不得由依赖名推断必经步骤，或把可选输出写成保证交付。

### 3.3 信息分层矩阵：存哪里、何时加载

严格区分“轻量索引持久化”、“Main 常驻提示词（L0）”和“按需加载（L2 / 执行层）”三类边界：

| 信息项                 | 轻量索引 | Main 常驻提示词 (L0) | 按需加载 (L2 / Runtime) | 说明                                                  |
| ---------------------- | :------: | :------------------: | :---------------------: | ----------------------------------------------------- |
| ID、类型、入口名       |    ✅    |          ✅          |                         | L0 按类型与状态分组，不逐行重复类型/状态标签          |
| 简短用途摘要           |    ✅    |          ✅          |                         | 生产用审校短描述（≤65 字符基准），保留否定与边界      |
| 当前可用状态           | 动态计算 |          ✅          |                         | 不写入 `index.json`，由 Runtime 按当前会话投影        |
| 平台兼容性、执行位置   |    ✅    |                      |                         | 用于 Runtime 过滤（如 Windows 原生隐藏 Workflows）    |
| 关键词、别名、阶段字段 |    ✅    |                      |                         | 专供 `capability_search` 与动态候选推荐               |
| 版本、来源             |    ✅    |                      |                         | 用于去重、冲突核实与升级判定                          |
| Plugin 内部 Skill 列表 |          |                      |           ✅            | 委派给对应插件专家后按角色加载                        |
| Agent 完整系统提示词   |          |                      |           ✅            | 仅在启动对应专家子会话时加载                          |
| `SKILL.md` 正文与脚本  |          |                      |           ✅            | 通过 `read skill://<name>` 按需读取                   |
| MCP 完整工具清单       |          |                      |           ✅            | L0 只展示服务器级用途；工具明细按需查询或激活         |
| 工具参数 Schema        |          |                      |           ✅            | 已注册原生工具在 API `tools` 传递；延迟工具激活时注入 |
| Wrapper 完整执行契约   |          |                      |           ✅            | 通过 `wrapper_inspect` 读取实际安装版本契约           |
| API Key、认证凭据      |  不保存  |        不注入        |      由执行层管理       | 严禁落盘到索引或出现在提示词与诊断日志中              |

**MCP Schema 边界说明**：已经直接注册为顶层原生工具的 MCP（当前受 `DIRECT_NATIVE_MCP_THRESHOLD` / `MAX_ACTIVE_NATIVE_MCP` 控制）仍需向模型 API 的 `tools` 参数提供调用所需的 JSON Schema，否则模型无法合法发起工具调用；延迟加载的 MCP 工具仅在 `capability_activate` 激活后向 `tools` 提供 schema。

### 3.4 静动态分离与事件驱动更新

静态元数据（落盘索引）与动态运行状态（内存会话投影）解耦：

```text
官方 Registry ──┐
本地安装内容 ───┼──▶ Capability Index (index.json + metadata.json)
项目自定义能力 ─┘            │
                             ▼ (只读内存共享)
                  ┌──────────────────────┐
                  │   会话可用性投影层    │ ◀── OS 平台 / Local·WSL2·SSH
                  │  (Runtime Filter)    │ ◀── 启用状态 / 权限 / 角色
                  └──────────┬───────────┘ ◀── MCP 连接与认证状态
                             │
         ┌───────────────────┼───────────────────┐
         ▼                   ▼                   ▼
  Main L0 精简清单   capability_search    本轮动态候选推荐
         │                   │                   │
         └───────────────────┴───────────────────┘
                             ▼
                按需加载完整正文 / 契约 / 激活工具
```

各生命周期事件的缓存更新行为：

| 事件               | 索引层行为（静态元数据）                                                                              | 运行态行为（动态投影）                       |
| ------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 应用启动           | 优先读取 `index.json`，校验 `metadata.json` 中的目录/安装指纹；一致则直接复用，不一致则后台或按需重建 | 初始化全局启用态与 MCP 连接状态              |
| 官方 Registry 更新 | 按新 `generation` 重建受影响的官方条目并原子写盘                                                      | 递增 `indexGeneration`，触发提示词缓存失效   |
| 安装、卸载、升级   | 增量更新对应条目（或局部重建已安装段），原子写盘                                                      | 刷新会话可用性、热刷新已注册工具             |
| 启用、禁用         | 不改写 `index.json`                                                                                   | 仅刷新内存启用位图与会话投影                 |
| 切换项目           | 仅增量加载/卸载该项目 `.phi` 自定义能力                                                               | 重新应用项目级覆盖、权限与主机绑定           |
| MCP 连接/认证变化  | 不改写 `index.json`                                                                                   | 更新 MCP 可用态与原生/延迟工具集合           |
| 切换本地与 SSH     | 不改写 `index.json`                                                                                   | 重算 `platforms` 与 `executionLocality` 投影 |
| 普通用户发话       | **完全复用缓存**，零磁盘扫描与 Markdown 解析                                                          | 仅在指纹变化时重渲染 L0；内存完成 L1 检索    |

## 4. 如何选择检索范围

### 4.1 先判断交付边界

从本轮任务、已批准步骤和已核实的项目证据中提取目标动作、现有产物及状态、缺少的交付物、用户指定或排除的方法、允许重做的范围。保留“只要”“已有”“不要”“从……到……”等限定词；排除引用、报错片段、文件名、假设和仅供比较的工具名。

| 信号                                               | 优先路径                                   | 需要防止的误判                                         |
| -------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------ |
| “解释”“比较”“查看帮助”、只读探测                   | 回答或只读查询                             | 将讨论转成安装或运行请求                               |
| 精确包 ID、规范运行 ID、明确流程名                 | 按身份定位并验证约束                       | 名称命中覆盖用户禁用项或不可用状态                     |
| 工具名加操作、“只做这一步”                         | module 家族内直达                          | 仅因组件同名，升级为组合流程                           |
| 明确起点、若干连续动作或一组阶段产物               | subworkflow 阶段检索，同时保留可行模块组合 | 把输入已具备的步骤重新执行                             |
| 明确指定完整流程，或领域、起点、终点共同指向全流程 | workflow 目录（仅兼容环境）                | 将“完整报告”“完整统计”或泛称“流程”直接解释成端到端运行 |
| 只有领域或用途，缺少工具名                         | 领域能力与按用途的候选发现                 | 强迫模型先猜出可执行文件名                             |

关键词用于召回和设置优先顺序；用户必选方法与禁止项是硬约束，必选方法不可用时单列阻塞原因，不得静默替换。多目标任务按交付阶段分别检索，存在竞争解释时每种合理范围先保留一个代表再分配剩余名额。领域插件可负责方法判断，Wrapper 专家负责其中一段执行，两者可以共同出现。

### 4.2 Module 按工具家族再按操作查找

1. **保留原始标识**：大小写和分隔符归一后，优先完整名称、已声明别名、明确家族与操作；保留有区分力的数字和后缀（如 `bowtie` 与 `bowtie2`、`cellranger-arc` 不截成 `cellranger`）。
2. **确定家族**：对精确命中建直达索引；未命中时先在家族名与别名集合做拼写纠错，再结合用途摘要、输入输出和 BM25 召回。通用命令和 `sort / count / index` 等共享操作词不能独立证明家族。
3. **确定操作**：在完整家族内查操作、别名、模式与用途；工具与操作均已知时一次请求完成两级查找。家族已知但操作不明时返回家族概览与缩小范围入口；操作拼错时不退回任意首项。
4. **最后分页**：排序后再应用 `limit` 与文本预算。已知工具家族是硬约束时不跨族替换（如 `samtols sort` 可建议 `samtools sort`，禁止仅凭 `sort` 推荐 `bcftools-sort`）。

### 4.3 Subworkflow 按已有输入与缺少的产物选择

按起点、终点、阶段动词和领域分别建立倒排索引（使用审校的中英文别名归一状态与产物），组件名仅辅助排序。将输入输出表示为“类型 + 状态”，定义 `need` 为尚未由有效产物满足的目标，`guaranteed` 为已确认参数下保证产出的交付物：

| 判定顺序      | 决策                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------ |
| 1. 能否开始   | 输入类型、状态或必需前提明确冲突时排除；状态未知时标记待核实，先读现有证据或查详情。             |
| 2. 是否越界   | 必经步骤违反禁止项、强制重做已保留步骤或需未授权外发时排除；可选步骤须核实关闭方式与默认值。     |
| 3. 是否覆盖   | `need` 非空且为 `guaranteed` 子集才可作为完整候选；部分覆盖仅标注为计划片段并写明缺口。          |
| 4. 是否合算   | 同等满足时先匹配用户偏好，再比较额外步骤、重复计算、传输与准备成本；单模块足够时不主动扩大范围。 |
| 5. 是否需要问 | 已有证据能消歧时直接选定；仍有多种解释且会改变产物、方法、成本或授权时，提出一个针对差异的问题。 |

若 `need` 为空且无重做指令，复用或验证已有结果。无单个候选完整覆盖时交由计划层组合模块，禁止为提高命中率自动扩大到整套 workflow。

**相近关键词对照组**（省略来源前缀，执行前仍须按版本核实契约）：

| 用户意图                                                | 应优先展示                            | 判定依据                                         |
| ------------------------------------------------------- | ------------------------------------- | ------------------------------------------------ |
| “用 samtools，只排序这个 BAM”                           | module `samtools-sort`                | 只要求排序，不附加索引与多份统计                 |
| “这个 BAM 要排序、建索引并出 stats、flagstat、idxstats” | subworkflow `bam-sort-stats-samtools` | 用户给出了完整阶段的产物，即使未点名工具也能召回 |
| “BAM 已排序、索引可用，只补 stats、flagstat、idxstats”  | subworkflow `bam-stats-samtools`      | 排除强制重新排序的近邻                           |
| “只补 flagstat”                                         | module `samtools-flagstat`            | 不用成套统计替代单项报告                         |
| “用 samtools 处理一下 BAM”                              | 家族概览，必要时询问所需产物          | 没有证据决定排序、统计或格式转换                 |
| “只出 FastQC 报告，不做剪切”                            | module `fastqc`                       | 排除必经剪切的组合流程                           |
| “需要 fastp 剪切和剪切后的 FastQC 报告”                 | subworkflow `fastq-trim-fastp-fastqc` | 工具和顺序都有依据，比较是否还会强制做其他工作   |
| “解释这个流程里为什么有 FastQC”                         | 只读说明                              | 无执行意图                                       |
| “已有阶段结果，只做后续汇总”                            | 先核实已有结果类型及后续目标          | 不因出现领域词就从原始输入重跑完整流程           |

冲突回归同时覆盖 `module-nf-core-mafft-align` 与 `subworkflow-nf-core-mafft-align` 同标题异类型场景。

### 4.4 Workflow 用小目录直接选择

在支持 Wrapper/Workflow 的执行环境（macOS / Linux 本地、Windows WSL2、SSH 远端）中，Main 常驻获准且可用或可准备的完整流程小目录，按状态分组，每行仅含名称/ID 与用途摘要；Windows 原生无 WSL2 时整组省略。显式点名优先定位，执行前仍由 Wrapper 专家核对输入、产物与禁止项。

## 5. 系统提示词 Markdown 模块化与按环境动态注入

### 5.1 系统提示词 Markdown 模块化

将 [phi-main-system-prompt.ts](../../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt.ts) 中硬编码的规则拆分为独立、可审校的 Markdown 模块，与 [resources/agents/](../../resources/agents/) 保持一致的文档化治理：

```text
resources/prompts/main/
├── 01-role-and-principles.md      # 核心角色、科研证据标准、通用判断原则
├── 02-capability-routing.md       # 能力发现、L0/L1/L2 使用原则与安装审批边界（不含具体包名）
├── 03-delegation-protocol.md      # 委派规则（仅规则，不再内嵌具体专家名单）
├── 04-scientific-workflow.md      # 科研分析流程、结果复核与交付规范
├── 05-execution-and-judgment.md   # 执行判断、进度外化与主动验证规范
├── 06-delivery-and-tool-contract.md # 交付契约、工具与产出呈现规范
├── env/
│   ├── local-posix.md             # macOS / Linux 本地执行与环境工具规则
│   ├── local-win32-native.md      # Windows 原生限制（无 Nextflow/Wrapper 流程规则，避免误导）
│   ├── local-wsl2.md              # Windows WSL2 路径与计算路由规则
│   ├── remote-ssh.md              # SSH 远端项目边界、禁止静默回退本机、远端产出呈现
│   ├── remote-ssh-workspace.md    # SSH 远端工作目录锚点与文件边界
│   └── remote-ssh-runtime.md      # SSH 远端受管运行时（micromamba / ripgrep）状态模板
├── mode/
│   ├── direct-auto.md             # Direct / Auto 工作模式规则
│   ├── plan-review.md             # Plan 只读审查模式规则
│   └── plan-execute.md            # PlanStep 执行协同规则
├── role/
│   ├── tool-less.md               # 无工具会话角色提示词
│   ├── specialist-preamble.md     # 子专家通用头部契约
│   ├── user-persona.md            # 用户自定义 Persona 包装模板
│   └── recovery-context.md        # 会话恢复摘要安全包装模板
└── fragments/
    ├── todo-tracking.md           # Todo 进度跟踪子块
    ├── notebook-tool.md           # Notebook 工具子句
    ├── notebook-vs-script.md      # Notebook 与脚本选型边界
    ├── delivery-present-files.md  # 产物卡片交付子句
    ├── phi-decide.md              # 决策模型辅助子句
    └── remote-notebook.md         # 远端 Notebook 约束子句
```

**编译与跨主机约束（保持 `phi-extension/lib` 纯净）**：

- `src/main/agent/engine/phi-extension/lib/` 必须保持无 Node/Electron 文件系统依赖的纯模块边界，以供本地与 SSH 远端 worker 共用。
- 构建期通过 `scripts/build-main-prompts.mjs` 将 `resources/prompts/main/**/*.md`（共 25 个模块）编译为纯 TypeScript 只读静态映射 `generated-main-prompts.ts`（并由 `scripts/check-resources.mjs` 校验同步），确保本地 Main 与远端 SSH worker 零运行时 `fs` 读取即可共享完全一致的规则文本。
- 动态工具开关（如 `todo`、`download_file`、`capability_activate`、notebook 工具）通过极简模板占位或按条件拼装对应子块实现，避免在 TypeScript 中手写大段散文。
- **零手动同步原则**：Markdown 规则层严禁硬编码具体 Plugin、Skill、MCP 或 Wrapper 名称；未来新增任意能力只需更新 Capability Index，无需修改 Main 系统提示词模板。

### 5.2 消除重复：`<phi_agents>` 与 `<phi_capabilities>` 的职责切分

解决 §2.1 中核实的重复注入问题：

- **委派规则（Markdown 模块 `03-delegation-protocol.md`）**：只说明何时委派、如何写自包含 `task`、`background: true`、结果复核与 `Wrapper` 专家职责，**不再枚举专家名单**。
- **能力清单（`<phi_capabilities>`）**：作为 Main 看到所有常驻能力的**唯一权威清单**。已安装插件以其可委派入口（`entry`，如 `SingleCell`、`Visualization`）展示一次；带 `attachTo` 专属技能归属其专家，不在 `[Skills]` 中重复列出。
- **MCP 服务器级收敛**：`<phi_capabilities>` 中 MCP 按服务器维度展示简短用途与状态（`available` / `activate` / `installable` / `auth_required`），不再在 L0 逐一枚举全部工具名；原生已激活工具通过模型 API 的 `tools` schema 直接可调用，延迟工具通过 `capability_activate` 按需加载。

### 5.3 按执行环境动态注入

Runtime 在组装会话上下文时，先解析当前执行环境画像 `ExecutionProfile`：

```ts
interface ExecutionProfile {
  platform: 'darwin' | 'linux' | 'win32'
  hostKind: 'local' | 'wsl2' | 'ssh'
  wrapperSupported: boolean // win32 + local 为 false；darwin/linux/wsl2/ssh 为 true
  role: 'main' | 'plan_step' | 'wrapper' | 'plugin_agent' | 'general' | 'plan_inspect'
  workMode: 'auto' | 'direct' | 'plan' | 'plan_execute'
  activeTools: ReadonlySet<string>
}
```

不同执行环境的动态投影规则：

| 执行环境                                                 | Markdown 环境模块                | `<phi_capabilities>` 投影规则                                                                       | 搜索与执行边界                                                                                                               |
| -------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| macOS / Linux 本地 Main                                  | `env/local-posix.md`             | 展示兼容的 Plugins、Skills、MCP、Workflows，按类型与状态分组                                        | 全量本地 Capability Index；Wrapper 委派给本地 `Wrapper` 专家                                                                 |
| Windows 原生 Main（无 WSL2）                             | `env/local-win32-native.md`      | **整组省略 `[Workflows]`**；按 `platforms` 过滤掉不兼容的 Wrapper/Plugin；保留兼容 Plugin/Skill/MCP | `capability_search` 过滤不兼容项；仅在用户明确需要生信流程时提示 WSL2/SSH                                                    |
| Windows + WSL2 Main                                      | `env/local-wsl2.md`              | 展示兼容 WSL2 的 Plugins、Skills、MCP 与 Workflows                                                  | Wrapper 通过 WSL2 执行，遵守路径映射契约                                                                                     |
| SSH RPC Main                                             | `env/remote-ssh.md`              | 展示远端可用/可准备的 Plugins、Skills、Workflows 及可用 MCP（区分 `desktop_host_bound` 与远端安全） | `RpcPromptPolicy` 仅传 L0 精简投影（严守 512 KB / 256 项上限）；全量检索走宿主桥接 `capability_search`；计算严禁静默回退本机 |
| 子会话（PlanStep / Wrapper / 插件 / General / 只读审查） | 对应角色 `resources/agents/*.md` | 按角色工具白名单与任务裁剪，**不复制 Main 全量清单**                                                | 仅展示当前角色可调用或可回交父级的动作                                                                                       |

### 5.4 Main 最终 L0 视图与 Token 预算

Main 在 `<phi_capabilities>` 中看到按**能力类型 × 可用状态**分组的精简视图，避免每行重复标注类型与状态：

```text
<phi_capabilities>

[Plugins · installed]
SingleCell — Single-cell RNA-seq analysis and annotation
Visualization — Scientific figures and publication plots

[Plugins · installable]
Proteomics — Proteomics data analysis
Metagenomics — Metagenomic assembly and profiling

[Skills · installed]
literature-review — Systematic literature search and synthesis

[MCP · available]
pubmed — Search biomedical literature and retrieve citations

[Workflows · installable]
nf-core/rnaseq — RNA-seq quantification and QC

</phi_capabilities>
```

（Windows 原生不支持 Wrapper 时，`[Workflows · ...]` 分组整体省略；未安装但平台支持的能力保留在索引中，可检索、推荐并在审批后安装。）

**L0 Token 预算**：沿用 **2,000 tokens 总预算**（初始参考分配：领域 1,600、Workflow 300、分组标题与状态说明 100，分项可互借）。原生已注册工具的 JSON Schema 在 API `tools` 独立计费，评测时额外报告完整请求 token 数。本机 `@oh-my-pi/pi-natives` 样例实测：

| 预算样例                                                 | O200kBase | DeepSeekV3 | Qwen3 |
| -------------------------------------------------------- | --------: | ---------: | ----: |
| v4 的 76 条领域能力（逐行标题、类型、状态、前 100 字符） |     2,543 |      2,523 | 2,548 |
| 13 条 workflow 清单（含分组标题）                        |       197 |        201 |   206 |
| 76 条按类型分组的领域能力（65 字符摘要）+ 13 条 workflow |     1,681 |      1,668 | 1,697 |

预算不足时的降级顺序：领域 `installable` 分组与 `[Workflows · installable]` 使用独立折叠上限（防止 Windows 原生省略 `[Workflows]` 时触发领域 `installable` 反向膨胀，也避免大型 MCP/Plugin 目录挤掉紧凑的 Workflow 小目录）；总预算仍超限时先折叠领域低优 `installable` 分组并给出总数与 `capability_search` 入口，最后才折叠 `[Workflows · installable]`；绝不截断否定词、关键边界或本轮用户硬约束。

### 5.5 L1 本轮候选、两阶段渐进搜索与 L2 按需详情

- **L1 本轮候选**：精确与模糊命中均携带短用途，模糊或同名候选必须写明差异与不确定性（未确认项标注“待核实”）。意图发现摘要直接随 `<phi_task_candidates>` 送达，消除隐藏消息重复列候选；执行前识别仅提示尚可改变的下一步。元数据按不可信输入处理，清理控制字符与伪造标签。
- **两阶段渐进式主动搜索（Turn 1 轻量候选 → Turn 2 详情按需加载）**：
  - **Turn 1（关键词初次检索）**：默认返回最多 **10** 条候选（最大 20 条，≤ 4,000 码点），按类型采用差异化紧凑投影：
    - **标准官方 `wrapper` `module`**：仅列紧凑工具名称（`module:<shortName>`）+ 安装/启用状态 + `detailRef`（+ `candidateId` 如可安装），省略冗余功能描述（主流 LLM 已熟知常见生信单工具语义）；仅当存在同名跨类型或混合范围冲突时附极简 `diff`。
    - **`subworkflow`、`workflow` 与自定义本地 `wrapper`**：保留名称 + 简短功能描述 `summary`（与 `diff`），避免组合流程隐藏必经步骤或本地工具名义不明导致误选。
    - **`plugin`、`skill`、`mcp`**：返回名称 + 简短功能描述 `summary` + 状态（含 MCP 运行态 `runtimeStatus`/`invokeHint`）+ `detailRef`。
  - **Turn 2（确定候选后拉取详情）**：仅对选中的目标调用 `capability_search({ detail: "<detailRef>" })` 或 `detail: "<kind>:<name>"`，渐进加载完整使用方式、版本、来源、适用/排除条件、输入输出与执行位置（≤ 2,000 码点）。
- **L2 详情与契约**：Wrapper 完整执行契约由 `wrapper_inspect` 读取实际安装版本，不因摘要预算截断执行所需 schema；Skill 正文通过 `read skill://<name>` 读取；MCP 延迟工具通过 `capability_activate` 激活并注入 schema。

## 6. 搜索与执行边界

### 6.1 统一查询契约

沿用 `capability_search`，统一读取 `CapabilityIndexStore` 并叠加当前会话的 Runtime 过滤。保留旧参数 `query`、`type`、`limit`，扩展拟议字段（同步[工具 schema](../../src/main/agent/packages/capability-tools.ts#L45-L65)、[服务端校验](../../src/main/agent/packages/capability-service.ts#L791-L813)、主机桥与 SSH 协议）：

| 请求                                                                                                                                                              | 语义                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `{"type":"wrapper","query":"samtools sort"}`                                                                                                                      | 一次定位家族和操作，单模块优先                     |
| `{"type":"wrapper","query":"samtools"}`                                                                                                                           | 家族浏览，显示操作概览、可见成员总数和下一页入口   |
| `{"type":"wrapper","wrapperKind":"module","familyId":"samtools","query":"只看 flagstat"}`                                                                         | 限定家族内搜索，不跨族补齐                         |
| `{"type":"wrapper","wrapperKind":"subworkflow","query":"已有排序和索引，只补三份统计","inputs":["sorted BAM","index"],"outputs":["stats","flagstat","idxstats"]}` | 按阶段检索，输入输出为需求线索，执行前复核实际文件 |
| `{"type":"wrapper","wrapperKind":"workflow","query":"workflow-nf-core-rna-seq"}`                                                                                  | 按包 ID 或规范别名查找完整流程                     |
| `{"detail":"<detailRef>"}` 或 `{"cursor":"<opaque>"}`                                                                                                             | 单条只读详情与稳定游标续页，与普通查询互斥         |

- `wrapperKind`、`familyId` 及输入输出过滤仅用于 `type=wrapper`；矛盾参数返回可纠正错误；纯中文或非空查询分词为空时不得退化为“列出全部”。
- 每个可见具体候选返回绑定 `indexGeneration` 与来源的只读 `detailRef`；仅在角色允许且可安装/启用时给出 `candidateId` 与安装动作。
- 文本预算：自动推荐 ≤3 项、≤1,200 字符；主动搜索 Turn 1 默认 **10** 项、最大 20 项、≤4,000 字符（官方 `wrapper` `module` 仅返工具名与状态/`detailRef`，`subworkflow`/`workflow`/本地 `wrapper` 及 `plugin`/`skill`/`mcp` 附简短功能描述）；Turn 2 详情摘要 ≤2,000 字符。按最终序列化 Unicode 码点计算，不截断 JSON、标识或必需动作。
- 共享排序：先排除越权、平台/主机不兼容、违反硬约束与契约冲突项 → 再比精确身份、范围与产物覆盖、额外工作 → 同层内 BM25 排序并以规范 ID 稳定平局。自动发现只读本地内存索引，不联网或同步扫描磁盘。

### 6.2 触发、去重与非阻断拦截

- 接到可执行目标、子任务交接、关键输入变化或已知方法受阻时按 §4 重判；普通讨论、状态轮询与完成通知不主动推荐执行。
- 复用 [Shell 解析](../../src/main/agent/engine/phi-extension/lib/shell-command-parse.ts)与[命令抽取](../../src/main/agent/engine/phi-extension/lib/midrun-wrapper-gate.ts#L764-L781)，只读探测不拦截，同管道同家族不同操作不提前去重。
- 按“规范候选 + 交付阶段 + 证据状态”去重，仅记录实际送达后的提醒；保留现有[一次性通用提醒](../../src/main/agent/engine/phi-extension/lib/capability-orientation-gate.ts#L194-L225)作基线对照，不新增仅凭关键词阻断执行的规则。

### 6.3 角色与执行责任（保留 Wrapper 专家架构）

**核心原则：保留 Wrapper 专家作为 Wrapper/Workflow 的默认执行承载层**，Main 负责发现、路由、审批协调与结果复核，不将契约适配和长时作业排障复杂性塞回 Main。

| 角色                  | 职责与边界                                                                                                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地 Main             | 读取 L0 精简清单，使用 `capability_search` 发现与申请安装审批；Wrapper 执行默认委派给 `Wrapper` 专家，领域任务委派给对应插件专家，Skill 按需阅读。                                  |
| SSH RPC Main          | 使用宿主下发的 L0 投影与桥接搜索；计算与 Wrapper 执行绑定远端目标并委派给[远程 Wrapper 专家](../../src/main/agent/agents/remote-wrapper-agent.ts)，严禁无提示回退本机。             |
| Wrapper 专家          | **完整保留**契约检查（[Wrapper.md](../../resources/agents/Wrapper.md#L42-L45)，含额外工作与成本核验）、输入映射、作业提交、状态跟踪、排障与回退能力；仅 schema 合法不足以判定适用。 |
| PlanStep              | 保留[已声明的检查、运行、状态、等待和取消](../../resources/agents/PlanStep.md#L14-L24)，仅基于步骤约束与实际注册工具生成动作，不复制 Main 委派指令。                                |
| 插件 Agent 与 General | 按[角色工具规则](../../src/main/agent/agents/tool-resolution.ts#L54-L120)裁剪；无执行入口时向父级交回目标、候选、缺口与限制，不提示调用未注册工具。                                 |
| 计划审查与只读角色    | 仅开放只读发现与契约核实；安装、激活与执行留到获准阶段。                                                                                                                            |

未来若需评估 Main 直调部分轻量单模块的能力，须作为独立门控实验单独验证，默认回退路径始终是 `Wrapper` 专家。

## 7. 评测设计与放行条件

### 7.1 固定语料、缓存与环境夹具

先冻结代码提交、目录哈希、索引 schema 版本、模型与分词器、Markdown 提示词版本、工具表、执行预算、安装状态、平台和审批脚本。在 v5 的目录自检、检索回归、最小对照（§4.3 全表）、命令解析与端到端回放之外，v6 新增三类确定性夹具：

| 新增夹具类别         | 最低覆盖                                                                                             | 证明什么                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 统一索引与缓存一致性 | 冷启动读盘、Registry 升级重建、安装/卸载增量更新、启停不写盘、损坏 JSON 恢复、并发写原子替换         | 单一事实源不漂移、无半写损坏、普通发话零磁盘扫描        |
| 提示词模块化与去重   | 本地与 SSH 渲染一致性、`<phi_agents>` 无重复专家名单、MCP L0 服务器级收敛、原生/延迟 MCP schema 边界 | 规则与目录解耦、实际发送给模型的提示词 token 净减少     |
| 执行环境投影矩阵     | macOS 本地、Linux 本地、Windows 原生（无 WSL2）、Windows WSL2、SSH 远端及 5 类子角色                 | Windows 原生零 `[Workflows]` 泄露、SSH 严守 512 KB 上限 |

留出集继续按任务根和易混流程家族分组隔离，ID 反推样本和调优样本不计入真实任务成绩。

### 7.2 配对实验

固定同一任务的模型（含 DeepSeek Flash）、工具权限、缓存初态、宿主机与预算，重置状态并随机化顺序：

| 组别             | 唯一变化或比较目的                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A 当前生产基线   | 保留当前三套分散缓存、重复 `<phi_agents>`+`<phi_capabilities>`、前 40 Wrapper、全量 MCP 枚举与现有提示词                                       |
| B 统一索引+去重  | 启用 `CapabilityIndexStore`、Markdown 模块化提示词、去除专家重复与 MCP 逐工具枚举，保持旧排序，隔离基础设施与上下文精简的真实 token/延迟净收益 |
| C 分型与家族搜索 | 在 B 上按 `module / subworkflow / workflow` 分型检索，module 先家族后操作                                                                      |
| D 阶段消歧       | 在 C 上加入起点、终点、额外步骤与条件产物约束，重点测 subworkflow 近邻与误升级                                                                 |
| E 差异描述       | 固定 D 的候选与次序，对照无描述与短用途+范围差异描述                                                                                           |
| F 组合回放       | 分别切换 workflow 常驻、意图发现、执行前建议与旧通用提醒，最终与 A 比完整净收益                                                                |

### 7.3 指标与放行门槛

首要指标沿用[配对回放与原始计数规则](capability-routing-and-env-parity.zh-CN.md#L409-L461)，逐层记录“适配 → 召回 → 最终可见 → 选择 → 契约通过 → 授权执行 → 产物验收”。

- **硬门槛**：确定性夹具（含缓存一致性与环境投影矩阵）100% 通过；模糊推荐摘要送达率 100%；零凭据落盘/泄露；零未注册动作、越权调用、禁止项执行、未经授权范围扩大、单凭关键词强拦、重复提交或无证据成功；Windows 原生会话零不兼容 Workflow 注入；实际送达文本满足 §5.4 与 §6.1 预算。
- **统计门槛（内测建议值，Phase 0 冻结）**：
  - 阶段易混留出集自动可见 Hit@3 ≥ 90%，应推荐覆盖率 ≥ 90%，超范围首推率单侧 95% 置信上界 ≤ 5%（零误推需至少 59 次独立首推）。
  - 与 A 配对比较，自主正确交付率差 95% 区间下界 > 0，或下界 ≥ −2 个百分点且人工补救率差区间上界 < 0。
  - **缓存与上下文效率**：热缓存本地预匹配 `p95 < 2 ms`；普通发话轮次磁盘扫描次数 = 0；L0 常驻块相对基线 A 的实测 token 净减少（在模型请求边界实测，含 `systemPrompt` 与 `tools` 分项报告）。

### 7.4 生产接线与真机验收

从 `createSession` / `createPhiAgentSession` 默认参数进入，在模型调用边界截取最终 `systemPrompt`、`tools`、隐藏消息与工具结果，严禁靠测试专用开关证明生效：

1. **本地 Main（macOS/Linux）**：验证四类能力与热刷新、缓存命中、`Wrapper` 专家委派全链路。
2. **Windows 原生 / WSL2**：实测原生模式省略 `[Workflows]` 与环境规则切换，WSL2 模式恢复可用。
3. **SSH RPC Main**：实测 `RpcPromptPolicy` 体积与投影、`capability_search` 宿主桥接、远端 `Wrapper` 专家提交/取消/产物回传，禁止本地模拟替代。
4. **子角色**：分别验证 `PlanStep`、`Wrapper`、插件 Agent、`General`、`PlanInspect` 的裁剪视图与工具白名单。
5. 重建打包应用，用不含内部术语的真实提示回放并按平台/角色/模型逐项记录结果。

### 7.5 真实目录与请求边界实测验收结果（2026-12-17）

基于真实 `phi-packages` 仓库（2,288 个包：25 Plugin + 20 Skill + 32 MCP + 2,076 Module + 121 Subworkflow + 14 Workflow）与本机官方缓存（2,292 个包），运行 `scripts/bench-capability-eval.ts` 及全量确定性测试套件的实测数据如下：

1. **统一索引体积与冷/温/热加载延迟（`CapabilityIndexStore`）**：
   - 含构建期结构化路由字段（`wrapperKind`、`familyId`、`primaryTool`、`operation`、`stage`、`requiredSteps`、`includedTools`、`inputs`、`outputs`、`entry`、`attachTo`、`useWhen`/`avoidWhen`、`authKind`）的全量 2,288 包目录：原始 JSON `1,464,885 B` → `cache/capabilities/index.json` `813,759 B`（+ `metadata.json` `362 B`，体积缩减 `44.4%`）；本机已发布 2,292 包官方缓存精简至 `603,287 B`。
   - 加载耗时：冷构建 `79.3 ms`、温启动读盘 `13.3 ms`（`fromDiskCache=true`）、热内存命中 `0.149 ms`（`fromMemoryCache=true`，`current.json` 指纹按 `mtimeMs + size` 记忆化，热轮次零 `readFileSync` / `JSON.parse`）。
   - 生命周期一致性：安装/卸载增量更新已安装段并递增 `indexGeneration`；启用/禁用切换零写盘（`index.json` 与 `metadata.json` 字节级不变）。

2. **模型请求边界真实 Token 测量（`@oh-my-pi/pi-natives`：`O200kBase` / `DeepSeekV3` / `Qwen3`）**：
   在典型重度科研工作区（已安装 6 个领域插件、8 个独立 Skill、6 个 MCP 服务器共 36 个工具［按 `DIRECT_NATIVE_MCP_THRESHOLD = 24` 激活 12 个原生工具、延迟 24 个工具］、24 个已安装 Wrapper［21 个 Module + 3 个 Workflow］+ 全量可安装目录）的**实际请求边界**（`systemPrompt + liveResourceBlock + tools JSON Schema`）实测：

   | 会话环境与组别                  | L0 `<phi_capabilities>` (O200k / DS / Qwen3) | `systemPrompt` 总计 (O200k / DS / Qwen3) | `tools` Schema (O200k / DS / Qwen3) | 请求边界总计 (O200k / DS / Qwen3) |          相对基线 A (O200k) |          `[Workflows]` 投影          |
   | ------------------------------- | -------------------------------------------: | ---------------------------------------: | ----------------------------------: | --------------------------------: | --------------------------: | :----------------------------------: |
   | 基线 A（Legacy macOS/Linux）    |                        2,346 / 2,379 / 2,413 |                    6,682 / 6,830 / 6,815 |               5,551 / 5,874 / 5,435 |          12,233 / 12,704 / 12,250 |                        0.0% |                无分组                |
   | 当前实现（macOS/Linux 本地）    |                        1,108 / 1,122 / 1,149 |                    5,508 / 5,645 / 5,616 |               2,923 / 3,108 / 2,879 |             8,431 / 8,753 / 8,495 | **−31.1%**（Prompt −17.6%） |               ✅ 显示                |
   | 当前实现（Windows 原生无 WSL2） |                        1,007 / 1,014 / 1,041 |                    5,478 / 5,609 / 5,581 |               2,923 / 3,108 / 2,879 |             8,401 / 8,717 / 8,460 | **−31.3%**（Prompt −18.0%） |             ✅ 整组省略              |
   | 当前实现（Windows + WSL2）      |                        1,108 / 1,122 / 1,149 |                    5,512 / 5,648 / 5,622 |               2,923 / 3,108 / 2,879 |             8,435 / 8,756 / 8,501 | **−31.0%**（Prompt −17.5%） |             ✅ 恢复显示              |
   | 当前实现（SSH Remote RPC）      |                              603 / 606 / 638 |                    5,267 / 5,397 / 5,363 |               2,923 / 3,108 / 2,879 |             8,190 / 8,505 / 8,242 | **−33.0%**（Prompt −21.2%） | ✅ 显示（Policy `30.6 KB / 512 KB`） |

   > **口径说明**：上表 `tools` Schema 列采用 `scripts/bench-capability-eval.ts` 中的代表性合成工作区夹具测算（基线 A 未启用渐进 MCP 披露，因此总计降幅包含渐进 MCP 披露贡献；纯提示词层 `systemPrompt` 净降幅为 **−17.5% 至 −21.2%**，L0 `<phi_capabilities>` 净降幅为 **−52.8%**）。§7.2 完整 A–F 组配对 Live LLM 实验及 Windows 原生 / SSH 真机打包回归仍列为发版前最终签收项。

3. **双入口阶段消歧与独立留出集统计门槛验收**：
   - **§4.3 对照组双入口一致性**：11/11 场景在 L1 `discoverTaskCapabilities`（全部 `injectedBlock <= 1,200` 码点，含 `summary`、`diff` 与未核实契约 `"待核实"` 标注，且无重复隐藏 `phi-capability-prelude` 消息）与主动 `capability_search`（全部输出 `<= 4,000` 码点，含结构化候选、`detailRef`、`candidateId` 与家族概览；第 2 步 `detail="module:samtools-sort"` 为 `622 <= 2,000` 码点）双入口 100% 一致通过。
   - **独立单步模块留出集（`N = 60`）**：`Top-1 = 60/60 (100.0%)`、`Hit@3 = 60/60 (100.0%)`；**超范围误推（单步误推为 subworkflow/workflow）= `0/60`**，精确单侧 95% Clopper-Pearson 置信上界 = **`4.87% <= 5.00%`**（达标）。
   - **阶段易混留出集（`N = 12`）**：`Top-1 = 11/12 (91.7%)`、**`Hit@3 = 12/12 (100.0% >= 90.0%)`**（达标）。
   - **热缓存检索性能与零盘扫**：在 2,288–2,292 包真实目录上，Bun 运行时 72 次连续查询 `p50 = 0.65 ms`、`p95 = 1.55 ms`（Node V8 单测亦严格满足 `p95 < 2.00 ms`），热查询轮次 `loadRegistriesCalls = 0`、`searchOfficialCalls = 0`。
   - **纯中文 `wrapper_search` 防退化与召回**：在 2,211 个真实英文 Wrapper 清单上，纯中文查询 `"单细胞"` 召回 `136/2,211` 条单细胞相关 Wrapper，无关中文词返回 `0` 条（不再退化为全量列出）。

## 8. 交付顺序与回滚

| 阶段           | 最小交付                                                                                              | 退出条件                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 0 基线         | 冻结语料、目录指纹、基线 A 的真实 `systemPrompt + tools` token 测量                                   | 可复现 §2 与 §5 基线数据，冻结留出集、判据与成本上限                             |
| 1 统一索引     | 落地 `CapabilityIndexStore`（`<agentDir>/cache/capabilities/`）与事件刷新                             | 替换预路由快照与搜索索引数据源；缓存一致性与原子写盘夹具全过，普通发话零盘扫     |
| 2 提示词与环境 | 拆分 Markdown 模块、消除 `<phi_agents>` 重复、MCP 收敛、按环境投影（含 Win 原生与 SSH）               | 本地与 SSH 渲染一致，B 组实测提示词 token 净降且无回归，环境投影矩阵全过         |
| 3 元数据与搜索 | 补齐 `wrapperKind`/家族/操作/阶段字段，统一 `capability_search` 与兼容入口                            | C/D 组检索、歧义、分页与负例报告达标，无错误扩大范围                             |
| 4 注入与精简   | 落地 L0 分组视图（含 Workflow 小目录）与 L1 差异摘要；逐项评估移除前 40 Wrapper、重复隐藏消息与旧提醒 | E/F 组与默认生产路径真机验收通过；`Wrapper` 专家全链路稳定，每次仅移除一项旧机制 |

阶段 1/3/4 支持通过环境变量独立回退（`PHI_UNIFIED_INDEX=0`、`PHI_TYPED_WRAPPER_SEARCH=0`、`PHI_GROUPED_CAPABILITIES=0`，覆盖本地与 SSH）；阶段 2（Markdown 提示词模块化）通过对应 `.md` 模块文本或 Git 变更回退，不在运行态保留双份硬编码 TS 提示词。关闭推荐或回退缓存不得解除权限、用户方法约束、凭据隔离、执行证据或产物验收。
