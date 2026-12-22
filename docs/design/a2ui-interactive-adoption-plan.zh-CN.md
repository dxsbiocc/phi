# Phi 对话交互层渐进引入 A2UI 实施计划

- **日期**：2026-12-22
- **状态**：Draft / Proposal
- **路线图对齐**：参考 [internal-beta-implementation.md](../roadmap/internal-beta-implementation.md)。本计划为不侵入 Internal Beta 主线（多会话并发、审批安全、本地历史可恢复）的低风险增量设计；Phase 1 可作为独立可控增量验证，Phase 2/3 视验证指标与 Post-Beta 节奏推进。

---

## 1. 背景与第一性原理决策

### 1.1 现状诊断

Phi 当前对话界面体量约 3.1 万行（`features/chat/` ~16.2k、`components/chat/` ~10.5k、核心消息/工具/交互组件 ~4.1k），其中绝大部分是与 Electron 本地工作台强耦合的**确定性应用壳层**（分帧合批流式 reconciler、虚拟滚动、CodeMirror 编辑器、后台多会话审批、科研重型可视化等）。

真正的体验断层不在对话壳层，而在**人机交互层**与**结构化展示层**之间：

1. **交互输入侧**（`src/renderer/src/components/UserInteractionPanel.tsx`、`src/main/agent/user-interaction-tools.ts`）：
   - 除 3 个硬编码特化分支（`PlanReviewPanel`、`MissingToolPromptCard`、`McpAuthPromptCard`）外，通用交互被锁死在 `ask_user_question`：**最多 4 题、每题 2~4 个纯文本选项**、单页翻页（`MobileStepper`），且底部自由文本输入与单选/多选互斥。
   - 遇到科研高频场景（如 5~15 个分析参数同时确认、边看多维指标边勾选候选、条件联动配置）时，用户被迫退回多轮自然语言打字。
2. **结构化展示侧**（`src/shared/uiBlockTypes.ts`、`src/renderer/src/features/chat/lib/uiBlocks.ts`）：
   - 已具备成熟的只读块管道（`metrics`、`table`、`steps`），含严格限流、Zod 校验、损坏兜底、表格排序与 TSV 导出，并已接入持久化回放。
   - 它是纯单向展示通道，没有“用户操作 → 回传 Agent 恢复执行”的挂起/恢复 IPC 闭环。

### 1.2 核心架构决策

基于第一性原理（**提升人机结构化通信带宽、控制 LLM 生成复杂度、最小化架构风险**）：

1. **拒绝全量迁移对话界面到 A2UI**：应用壳层、流式引擎、Composer、Sidebar、本地文件联动继续使用原生 React 19 + MUI 9 实现。
2. **先切入 `UserInteractionPanel`，不先替换 `uiBlocks.ts`**：
   - `UserInteractionPanel` 已有完整的挂起/取消/回传闭环（`AgentUserInteractionRequest` / `AgentUserInteractionResponse`），且是单次事务生命周期（发起 → 本地草稿 → 提交 → 结束），工程风险远低于消息流常驻动态 UI。
   - 现有 `uiBlocks.ts` 的 3 个只读块已经稳定且轻量，强行替换为 A2UI 收益为负（增加 Token 与复杂度，还可能丢失原生表格 TSV 导出）。
3. **采用 A2UI 协议的严格子集（12 个高频 MUI 9 原语），不做全量 MUI 映射**：
   - 组件池收敛在 12 个正交原语内，既是最低开发维护成本，也是 LLM 一次生成校验通过率最高的甜点区。
4. **渲染内核独立沉淀，一套 Catalog 吃两头**：
   - Phase 1 沉淀独立的 `<A2UISurfaceRenderer />` 服务交互入口；Phase 2 验证通过后，直接复用同一渲染内核作为 `uiBlocks` 的新扩展块类型（与 `metrics`/`table`/`steps` 并存）。

---

## 2. 严格边界定义

### 2.1 In Scope（本计划覆盖）

- 定义 A2UI 严格子集的 Shared 协议契约与 Zod 防御校验（`src/shared/a2uiTypes.ts`）。
- 扩展 `AgentUserInteractionRequest` / `AgentUserInteractionResponse`，在 `UserInteractionPanel` 增加 `a2ui` 分支。
- 新增面向复杂交互的 Agent 工具（与 `ask_user_question` 并存，不删除、不替换简单选择框）。
- 实现 12 个高频 MUI 9 原语的受控适配层、基础条件显隐（`visibleWhen`）、错误边界与自动降级。
- 交互提交后的只读回执持久化（`messages.jsonl`）与国际化支持（中/英文，遵循 [ui-localization.md](../architecture/ui-localization.md)）。
- Phase 2（条件触发后）：在 `uiBlocks` 中新增只读 A2UI 展示块，复用同一渲染内核。

### 2.2 Out of Scope（明确不做）

- **不迁移**对话壳层（`ChatView`、`ChatMessageList`、`ChatComposer`、`ChatStatusDock`、`SessionSidebar`）。
- **不替换**简单单选/多选工具 `ask_user_question` 及其现有卡片。
- **不替换**现有 3 个特化交互卡片（`PlanReviewPanel`、`MissingToolPromptCard`、`McpAuthPromptCard`）。
- **不删除**现有 `uiBlocks.ts` 的 `metrics`、`table`、`steps` 原生实现。
- **不实现**通用表达式求值引擎、任意 JS/HTML 执行、或任意 MUI `sx` 样式透传。
- **不迁移**重型领域可视化内部渲染（Molstar 3D、Plotly/Vega、Cytoscape、CodeMirror Diff）；未来若需嵌入，仅以宿主白名单原子组件形式传入数据引用。
- **不处理**流式日志、终端输出、高频进度条等高频刷新内容。

### 2.3 安全与稳定性红线

1. **安全审批物理隔离**：`bash` / `powershell` / `edit` / `write` 等高危权限审批门禁必须由宿主硬编码控制，**绝不允许**通过 A2UI 渲染，防止提示词注入伪造安全提示或隐藏危险操作。
2. **Data vs Code 原则**：严禁渲染 raw HTML、严禁 `eval`/动态函数、严禁执行协议内的任意链接脚本；所有外链/本地路径动作必须走 Phi 现有安全打开机制。
3. **永不阻塞会话**：任何协议解析失败、未知组件或渲染异常都必须自动降级（服务端返回校验错误自纠，或前端降级为纯文本摘要 + 自由输入框 + 取消按钮），不得白屏或导致会话死锁。

---

## 3. 工具与路由触发规范

在工具描述与系统提示词中明确分层路由，防止模型滥用 A2UI 导致延迟和 Token 膨胀：

| 使用场景 | 目标通道 | 触发条件 |
| :--- | :--- | :--- |
| 简单澄清（1~4 道单选/多选题） | `ask_user_question`（保持现有） | 无需数值输入、无需条件联动、每题 2~4 个简短文本选项 |
| 高危工具执行确认 | 宿主硬编码审批流（保持现有） | 任何权限门禁（`ask` 模式） |
| 简单静态指标 / 单表 / 步骤进度 | `render_blocks`（保持现有 `uiBlocks`） | 纯只读展示，无需筛选/分页/回传动作 |
| **复杂结构化交互** | **A2UI 交互工具（Phase 1 新增）** | **满足以下任意一条时触发**：<br>1. 需同屏确认或调节 **≥ 3 个异构参数**（数值/滑块/下拉/开关组合）<br>2. 需**边对比多维数据表边勾选候选条目**（候选化合物/基因/文献/方案）<br>3. 存在**条件联动显隐**（选择选项 A 展开字段组 X，选择 B 展开字段组 Y）<br>4. 需用户**勾选启停并微调执行前清单**（批量文件操作/流水线草案/报告大纲） |
| **复合交互式只读摘要**（Phase 2） | `render_blocks` 的 `a2ui` 块 | 信息维度多，需 `Tabs` 分组或 `Accordion` 折叠压缩篇幅，且无需挂起等待用户提交 |

---

## 4. Phase 1 最小组件 Catalog（12 个高频 MUI 9 原语）

Catalog 必须严格受控，仅暴露业务语义属性，不透传任意 CSS/MUI props。

| 类别 | 组件名 | 宿主 MUI 9 映射 | 允许的关键属性 |
| :--- | :--- | :--- | :--- |
| **布局 (3)** | `Stack` | `Stack` | `direction` (`row`/`column`), `gap` (`sm`/`md`/`lg`), `children` |
| | `Section` | `Paper` / `Accordion` | `title`, `description?`, `collapsible?`, `defaultExpanded?`, `children` |
| | `Tabs` | `Tabs` + `Tab` | `items: [{ id, label, children }]` |
| **展示 (3)** | `Text` | `Typography` | `text`, `variant` (`title`/`body`/`caption`), `tone` (`default`/`secondary`/`warn`/`error`) |
| | `Badge` | `Chip` | `label`, `status` (`ok`/`warn`/`error`/`neutral`) |
| | `SelectableTable` | 复用 `TableBlock` 视觉 + 首列 `Checkbox` | `columns`, `rows`, `bindPath`（绑定选中行 ID 数组）, `maxSelect?` |
| **输入 (5)** | `TextField` | `TextField` | `bindPath`, `label`, `inputType` (`text`/`number`), `placeholder?`, `helperText?`, `required?`, `min?`, `max?` |
| | `Slider` | `Slider` + 数值显示 | `bindPath`, `label`, `min`, `max`, `step`, `unit?` |
| | `Select` | `Select` / `RadioGroup` | `bindPath`, `label`, `options: [{ value, label, description? }]`, `presentation?` (`dropdown`/`radio`) |
| | `CheckboxGroup` | `FormGroup` + `Checkbox` | `bindPath`, `label`, `options: [{ value, label, description? }]` |
| | `Switch` | `FormControlLabel` + `Switch` | `bindPath`, `label`, `helperText?` |
| **动作 (1)** | `Button` | `Button` | `actionId`, `label`, `variant` (`primary`/`secondary`), `requiresValid?` |

### 4.1 声明式条件显隐（唯一允许的动态规则）

所有布局、展示、输入节点支持可选字段 `visibleWhen`：

```ts
type VisibleWhen =
  | { path: string; equals: string | number | boolean }
  | { path: string; in: Array<string | number | boolean> }
  | { path: string; truthy: boolean }
```

- 不支持嵌套布尔逻辑树、不支持脚本表达式，优先保证可预测性与校验简洁性。
- 被隐藏的输入字段在提交时跳过必填校验（`required`），且可在 `dataModel` 中按需裁剪。

---

## 5. 分阶段实施路线

### Phase 1：交互入口 MVP（预计 1 周）

1. **契约与校验层**：
   - 新增 `src/shared/a2uiTypes.ts`：定义 12 个组件的 Zod Schema、限流常量（`MAX_NODES = 40`、`MAX_DEPTH = 5`、`MAX_TEXT_LENGTH = 300`、`MAX_TABLE_ROWS = 100`、`MAX_TABLE_COLUMNS = 10`、`MAX_OPTIONS = 20`）、`dataModel` 路径校验（禁止原型污染键 `__proto__`/`constructor`/`prototype`）。
   - 扩展 `src/shared/agentInteractionTypes.ts`：`AgentUserInteractionRequest.a2ui` 与 `AgentUserInteractionResponse.a2uiResult`。
2. **主进程工具与接线**：
   - 在 `src/main/agent/` 新增 A2UI 交互工具，复用 `user-interaction.ts` 现有的会话挂起、取消、超时/中断清理与多会话路由机制。
   - 在主会话生产默认配置中注册该工具，并更新工具路由指引（遵守 `AGENTS.md` 生产默认接线契约，禁止 shadow-only/flag-gated）。
3. **前端渲染内核与交互面板集成**：
   - 遵循 [frontend-feature-boundaries.md](../architecture/frontend-feature-boundaries.md)，在 `src/renderer/src/features/chat/components/a2ui/` 实现 `<A2UISurfaceRenderer />` 及 12 个受控组件适配器。
   - 在 `src/renderer/src/components/UserInteractionPanel.tsx` 增加 `request.a2ui` 分支，包裹 `ErrorBoundary` 与降级回退 UI。
   - 提交后向 `messages.jsonl` 写入紧凑的只读提交回执（`actionId` + 格式化键值对摘要），历史会话回放时不重建活表单。
4. **验证与门禁**：
   - 单元测试：Zod 白名单校验、非法节点/深度超限/原型污染拦截、`visibleWhen` 显隐与必填校验、ErrorBoundary 降级。
   - 端到端接线测试：通过真实生产会话入口默认参数验证该工具已注入 LLM payload，并模拟完整 `request → render → edit → submit → tool_result` 闭环。
   - 运行 `npm run check:architecture`、`npm run typecheck` 及相关测试集。

### Phase 2：复用内核反哺 `uiBlocks.ts`（Phase 1 验收达标后启动）

1. 在 `src/shared/uiBlockTypes.ts` 扩展 `uiBlockSchema`，新增 `{ type: 'a2ui', ... }` 只读变体（通过子集 Schema 禁用 `Button` 提交动作与可变输入态）。
2. `UiBlocksCard` 复用 Phase 1 的 `<A2UISurfaceRenderer mode="readonly" />`，保留 `TableBlock` / `MetricsBlock` / `StepsBlock` 原生路径不变。

### Phase 3：生态扩展（Post-Beta 按需启动）

1. 允许第三方 Skill / Plugin / MCP 在 tool result 或交互请求中声明受控 A2UI 子集 payload。
2. 若未来启动 Mobile Companion（Flutter/SwiftUI/RN），直接复用同一 `src/shared/a2uiTypes.ts` 协议定义。

---

## 6. 验收标准与 Go/No-Go 门禁

### 6.1 Phase 1 工程上线验收标准（必须全部通过）

- **契约与安全**：
  - 任意未在 12 组件白名单内的类型、超过最大深度/节点数、含原型污染键或含 raw HTML 的 payload 均被服务端 Zod 与前端防御层拦截。
  - 权限审批流（`bash`/`edit`/`write`）完全独立，不经过 A2UI 渲染路径。
- **稳定性与降级**：
  - 构造损坏的 A2UI payload 或组件运行时抛错时，界面不白屏、不卡死会话，自动降级显示可读摘要与自由输入框/取消按钮。
  - 切换会话、后台挂起、停止生成、应用重启恢复时，A2UI 交互请求的生命周期行为与现有 `ask_user_question` 完全一致；历史记录中已提交的交互只渲染为冻结的只读摘要。
- **架构与默认接线**：
  - 新增前端代码全部位于 `src/renderer/src/features/chat/` 下，单文件不超过 600 行，`npm run check:architecture` 通过。
  - 中/英文 UI 文案完整接入现有 i18n 字典，切换语言实时生效且不丢失表单草稿状态。
  - 通过生产默认入口的端到端测试，确认工具定义与提示词路由在默认选项下生效（无死线、无 flag 隐藏）。

### 6.2 Phase 1 上线后量化指标（决定是否进入 Phase 2 的 Go/No-Go 门禁）

在内部 Beta 使用 **1~2 周**后，统计以下真实运行指标：

| 指标 | Go（进入 Phase 2）标准 | No-Go / 需收敛信号 |
| :--- | :--- | :--- |
| **LLM 一次生成 Zod 校验通过率** | **≥ 90%**（重试后 ≥ 98%） | < 85%：说明 Catalog 仍偏复杂或 Prompt 约束不足，需先裁剪属性再扩展 |
| **多参数/筛选类任务澄清轮次** | 平均澄清轮次从 **3+ 轮降至 ≤ 1.2 轮** | 仍需多轮追问：说明组件组合或 `visibleWhen` 未覆盖真实痛点 |
| **用户取消 / 退回手打比例** | **< 15%** | ≥ 25%：说明生成的表单冗长、默认值不合理或交互体验不如直接回复 |
| **误触发率（简单单选却滥用 A2UI）** | **< 10%** | ≥ 20%：需收紧工具描述中的触发边界，把简单问答压回 `ask_user_question` |
| **前端降级 / 渲染异常率** | **< 1%** | ≥ 2%：暂停扩展，优先加固渲染适配器与 Schema 约束 |
