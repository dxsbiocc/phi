# Plan 只读探查硬化、流式数据预检、评审权限覆写与 `/learn` 经验闭环方案（定稿执行版）

- **状态**：已定稿并实施（分支：`feat/plan-readonly-compute-and-learn`）
- **定稿日期**：2026-12-04
- **关联文档**：
  - `docs/design/plan-execute-design.md`
  - `docs/roadmap/scientific-trust-implementation.md`
  - `docs/design/learn-experience-routing.zh-CN.md`

## 1. 背景与第一性原理复盘

在真实生物信息学与多组学定量分析场景（如 RNA-seq 样本聚类、文库大小检查、单细胞矩阵预检）中，原二元步骤模型暴露出五类结构性断层：

1. **只读契约失语与跨路径盲扫**：`propose_plan_steps` 的 `access` 枚举缺乏工具边界说明，主智能体将“只统计大表、不改文件”的步骤标为 `read`；子智能体（`PlanStep`）被剥夺 `bash` / `write` 后缺乏明确边界提示，面对数万行矩阵反复跨路径盲扫引发长达 10 分钟空转与越界审批弹窗。
2. **确定性阻断盲目重试与科研报错洗白**：
   - `decideFailurePolicy` 对 `blocked` / `not_found` 仍消耗第 2 次无指导原样重试；
   - 科研模式下 `research-handoff.ts` 的 `summarizeSpecialistRuntimeError` 仅放行网络/HTTP 正则，导致宿主后置校验错误（如 `Post-step verification failed: keyMetric ...`）在重试、暂停诊断与状态恢复中被静默洗白；
   - `replanPrompt` 在非科研模式下遗漏了 `step.error` 与 `failureHistory`。
3. **缺少零依赖流式科研探查原语与大表核验截断**：规划调研期、`read` 步骤与 `ScientificAudit` 缺少常数内存的大表/组学元数据探查工具；同时 `scientific-verdict-crosscheck.ts` 对超过 `1 MiB` 的本地结果表直接跳过行数与多行数值核验。
4. **评审阶段缺少零延迟人工权限覆写逃生阀**：用户发现某步被错标为 `read` 时，只能打字走 `Revise` 重跑整轮大模型推理，缺少一键升权开关。
5. **主/子智能体经验断层**：项目流程经验 `learned.md` 仅注入主会话未透传给 `PlanStep`，且缺少显式的 `/learn` 成败对比复盘与三层知识路由机制。

## 2. 架构取舍总览（含废弃原 M3 的第一性原理依据）

| 阶段模块 | 最终决策 | 核心技术方案 |
| --- | --- | --- |
| **强化版 M1：运行守卫、报错保真与评审权限开关** | **实施（P0）** | 补齐 `access` 契约与 `step-prompt` 只读边界说明；`blocked`/`not_found` 免自动重试；`ToolLoopGuard` 只读盲扫 5 次警告 / 8 次硬阻断；放行宿主可信确定性校验报错；评审面板 `PlanAccessMark` 手动切换 `read`/`write` 并自动重评估 `ScientificAudit` |
| **强化版 M2：零依赖流式 `inspect_dataset` 与大表核验** | **实施（P1）** | 纯 Node 流式解析 CSV/TSV/gz + Parquet/HDF5 头尾元数据，输出 library size 求和、`value_domain_hint`（区分 `raw_counts` 与 `normalized`）、跨表 ID 对齐预检 `compareIdsWith`；同步解除本地 `> 1 MiB` 结果表交叉核验截断 |
| **原 M3：第三态 `compute_readonly`（受控只读 `bash`）** | **正式废弃** | 维持纯粹的 `read` / `write` 二元契约，不为长尾自定义脚本引入第三态 |
| **Workstream D：`/learn` 经验闭环与子智能体经验桥接** | **实施（P1）** | 内置 `learn` 核心技能与 `/learn` 斜杠指令展开，按三层认识论路由分流至项目记忆、领域 `SKILL.md` 或 `$create-wrapper` 封装提案；通过 `step-lessons.ts` 将 `learned.md` 安全裁剪注入 `PlanStep` |

### 为什么正式废弃原 M3（`compute_readonly`）？

1. **现有路径锁已满足并发诉求**：`plan-scheduler.ts` 的 `writesConflict` 本就支持声明了互不重叠 `writes` 前缀（如 `results/qc/lib_sizes.tsv` 与 `results/qc/pca.tsv`）的多个 `write` 步骤跑满并发。
2. **自定义计算落盘留痕更契合科研可信度**：凡超出 `inspect_dataset` 范畴、需编写自定义 Python/R 脚本的统计检验，将其产物落盘到明确子路径（走 `write` 步 + `table_schema` 校验 + `.phi-context.json` 溯源），远比只留在临时 `stdout` 文本中更可复现、可审计。
3. **无 root 远端 SSH 集群无法构建真只读 `bash` 沙盒**：应用层命令正则无法拦截 Python/R 进程内部的 `open(..., 'w')`，而在受限高校/医院 HPC 节点上无法依赖内核级 mount namespace，强推只读 `bash` 只会制造伪安全边界与误伤。
4. **避免打破全栈二元状态契约**：保持 `PlanStepAccess = 'read' | 'write'` 让状态机、持久化恢复、远端 RPC 与 UI 保持极简正交。

## 3. 核心实现清单

### 3.1 强化版 M1 与评审权限覆写
- `src/main/agent/plan/model/failure-policy.ts`：`blocked` 与 `not_found` 直接转入 `step_failed` 暂停，不再盲目消耗第 2 次同权限自动重试。
- `src/main/agent/engine/phi-extension/lib/tool-loop-guard.ts`：针对无 `bash`/`write` 的纯只读会话维护跨路径探查失败计数（不被穿插的 `glob` 清零），满 5 次发出警告引导返回 `blocked`，满 8 次硬阻断继续盲扫。
- `src/main/agent/agents/research-handoff.ts` & `src/main/agent/plan/replan-prompt.ts`：幂等保留 `Post-step verification failed:`、`Cross-step scientific incompatibility:`、`Preflight check error:`、`Phi loop guard blocked` 等宿主可信诊断，同时继续严格过滤不可信子进程原始 stderr；补齐 `replanPrompt` 中的 `error` 与 `failureHistory`。
- `src/main/agent/plan/execution/step-prompt.ts` & `src/main/agent/engine/phi-extension/extensions/plan-steps.ts`：显式注入只读步能力边界与最多 `1024` 字节的项目 `learned.md` 流程经验。
- `PlanAccessMark.tsx` / `PlanReviewPanel.tsx` / `plan-review-request.ts` / `session-runtime.ts`：支持评审卡片一键将 `read` 升权为 `write`（对含 `writes`/`checks` 的 `write` 步降权做拦截提示并辅助填写修订意见），后端在批准时应用 `accessOverrides` 并重跑 `validatePlanSpec` 与 `ensureScientificAuditPlanStep`。

### 3.2 强化版 M2 流式 `inspect_dataset` 与大表核验
- `src/main/agent/engine/phi-extension/lib/inspect-dataset.ts` & `extensions/inspect-dataset.ts`：支持 `schema`、`column_stats`、`value_counts`、`omics_summary` 与 `compareIdsWith`（自动诊断 Ensembl `.version` 后缀及连字符/下划线不匹配），同时接入规划期只读白名单、`PlanStep` 与 `ScientificAudit`。
- `src/main/agent/verification/scientific-verdict-crosscheck.ts`：对超过 `1 MiB` 的本地表格及 `.csv.gz` / `.tsv.gz` 启用流式精确核验 `__row_count__` 与列数值匹配。

### 3.3 `/learn` 三层经验内化闭环
- `resources/skills/learn/SKILL.md`、`src/renderer/src/lib/learnSlashCommand.ts`、`src/main/agent/memory/step-lessons.ts`：详见 `docs/design/learn-experience-routing.zh-CN.md`。

## 后续架构决策：组合能力（2026-12-04）

用户要求将 Read、Compute、Write 作为可组合能力，而非三种互斥状态。后续实现以 [PlanStep 可组合能力契约](../design/plan-step-capabilities.zh-CN.md) 为准：保留 `access` 二元写入投影与历史计划兼容性，独立声明计算和写入能力；原 M3 的任意只读 shell 仍不实施。本节取代上文关于长期二元能力模型的取舍，不改变只读计算必须采用受控工具的约束。

### 调度与验收收敛

后续复核确认，仅凭模型声明的 `writes` 无法证明读写隔离。内部 beta 调度改为单计划内写步骤独占、只读步骤并行，保留规范化产物路径用于溯源；不声称跨计划或外部进程隔离。新提案需明确能力组合和真实工具可用性，历史已启动步骤保留兼容；科研审计依据科研风险而非写权限。性能验收以实测为准。
