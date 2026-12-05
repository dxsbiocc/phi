# `/learn` 显式成败复盘与三层认识论经验路由设计

- **状态**：已实施（分支：`feat/plan-readonly-compute-and-learn`）
- **日期**：2026-12-04

## 1. 第一性原理出发点

在生信与科研计算任务中，智能体经历“首次失败 → 定位根因 → 修正跑通”后产生的经验具有截然不同的**有效半径**与**契约刚性**。若将所有经验一刀切写入全局 Skill，会把单数据集怪癖污染到其他项目；若将临时调通的脚本自动打包为 Wrapper，则会破坏 Phi Wrapper 体系对版本化 Nextflow、主产物确定性校验与环境锁定的最高可信度承诺。

因此，`/learn` 采用**显式触发 + 证据门禁 + 三层认识论路由（3-Tier Epistemic Routing）**设计，同时打通项目 `learned.md` 向 `PlanStep` 子智能体的预算化透传。

## 2. 三层认识论路由矩阵

| 层级 | 知识属性 | 典型生信实例 | 落盘目标载体 | 安全与质量约束 |
| --- | --- | --- | --- | --- |
| **Tier 1：项目特异事实与避坑约定** | 仅对当前仓库/队列/计算节点成立 | Ensembl ID 带 `.12` 版本后缀、样本名 `-` 与 `_` 映射、HPC 临时目录需挂 `/scratch` | **Project Memory**（`learned.md` 流程约定 + `empirical.json` 实证记录） | 单条精简（≤ 280 字符），经 `step-lessons.ts` 脱敏后按 ≤ 1 KiB 预算自动注入后续 `PlanStep` |
| **Tier 2：跨项目可复用领域方法论** | 跨项目通用、依赖上下文判断的 SOP 与排障树 | 跨组织单细胞四步锁定链路、DESeq2 稀疏矩阵回退策略、含明确 Anti-patterns 的质控规范 | **Domain Skill**（项目级 `.phi/skills/<slug>/SKILL.md` 或用户级技能目录） | 必须包含 `Anti-patterns (What Failed & Why)` 反例护栏；写入前经 `ask_user_question` 确认作用域 |
| **Tier 3：固定契约确定性计算管线** | 参数固定、输入输出契约严密、需跨批次重跑溯源 | 标准 `fastp + Salmon` 定量或标准化变异过滤管线 | **Wrapper 正式提案**（转交 `$create-wrapper`） | **严禁**静默生成残次 Wrapper；仅输出输入/输出契约、参数表与环境依赖提案 |

## 3. 核心模块接线

1. **前端斜杠快捷入口（`src/renderer/src/lib/learnSlashCommand.ts` & `ChatView` / 会话提交）**：精确识别行首 `/learn` 或带 `引用文件：` 前导块的 `/learn [焦点主题]`，不误伤 `/learn/data.csv` 文件路径或 `/learning` 普通单词，展开为绑定 `$learn` 核心技能的结构化复盘指令。
2. **核心内置技能（`resources/skills/learn/SKILL.md`）**：注册于 `CORE_SKILL_NAMES`，默认全局可用且通过 `check:skills` 与 `check:resources` 校验。
3. **主/子智能体记忆桥接（`src/main/agent/memory/step-lessons.ts` → `step-prompt.ts`）**：从当前项目记忆目录读取 `learned.md`（保持最新经验优先顺序），剥离控制字符、反引号与尖括号，按最多 8 条、`1024` UTF-8 字节上限注入 `PlanStep` 提示词。
