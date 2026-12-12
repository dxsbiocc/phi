# Todo 状态机、生命周期解耦与跨协议同步修复计划

- **文档状态**：已审核修订（待实施）
- **目标分支**：从 `main` 切出独立分支 `fix/todo-lifecycle-and-sync`
- **关联问题**：
  1. 任务失败/中断停止后，Todo 胶囊与列表项图标仍持续旋转（`1/4 · In progress`），未切换为错误/中断状态；
  2. 任务失败重试或发送 `继续` 并正常完成后，Todo 仍停留在旧的 `2/3 · In progress` 且持续旋转；
  3. 正常完成的任务（甚至时间线刚执行完 `todo` 工具调用），Todo 仍停留在 `0/4`、`1/4`、`4/5 · In progress` 不更新或继续旋转；
  4. 时间线中 Cursor 原生 `todo` 工具卡片显示为重复的 `todo todo`。

---

## 1. 第一性原理复审：问题本质与方案修订

### 1.1 四个表象背后的三个底层违背

将所有现象还原到系统不变量，本质是 3 个违背第一性原理的设计缺陷：

1. **混淆“计划态（Task Status）”与“执行态（Run Lifecycle）”**
   - Todo 快照中的 `in_progress` 是**模型声明的任务进度**，不是**Agent 正在运行的进程信号**。
   - 旋转动画（spinner）在交互语义上只代表 **系统当前正在执行（`isGenerating === true`）**。一旦当前会话处于空闲态（run 已 `failed`、`interrupted` 或 `completed`），任何静态快照都不允许继续旋转。
2. **协议兼容只做一半（允许建表、禁止改表）**
   - `src/main/agent/engine/phi-extension/extensions/todo-compat.ts` 的 `rewriteTodoInput()` 只把全为 `pending` / `in_progress` 的 `TodoWrite` 风格调用 `{ todos: [...] }` 重写为 OMP 的 `{ op: 'init', items }`；一旦后续调用包含 `completed` / `abandoned` / `blocked`，它直接原样放行，导致 OMP `TodoTool` 报 schema 校验错误（`isError: true`），渲染层 `latestTodoSnapshot()` 忽略错误调用，进度从此冻死在 `0/4` 或 `1/4`。
   - Cursor 路由下，`@oh-my-pi/pi-ai/src/providers/cursor.ts` 在服务端快照含 `totalCount` 不一致、未完成 `dependencies` 或重名时拒绝镜像（输出 `"Todo snapshot not mirrored"` 且无 `details.phases`），同时 `buildTodoDisplayArgs()` 丢弃了 `id`；渲染层回退函数 `extractTodoSnapshotFromArgs()` 仅支持精确全等 `content` 匹配，无法处理按 `id`、空白/大小写变化或局部更新的 `merge: true` 场景。
3. **跨 Run 生命周期断层与 Harness 盲区**
   - `latestTodoSnapshot(messages)` 跨整个会话无差别取最后一次成功的 `todo` 工具卡片，不感知该快照所属的 run 是已失败、已中断还是已结束。
   - `src/main/agent/engine/phi-extension/extensions/execution-harness.ts` 仅在 `onToolStart` / `onToolResult` 设置 `todoTouchedInRun = true`，但 Cursor 原生 `todoSync` **不触发 `tool_execution_start`**（只发 `tool_execution_end`），且用户发 `继续` 时 `onBeforeAgentStart` 会调用 `resetRun()` 将其清零，导致防提前结束检查在 Cursor 和“失败后继续”场景下失效。

### 1.2 二次第一性原理审核后的 5 项关键修订

对比初版思路，本次代码级核查修正了以下 5 个关键架构细节，避免过度设计或引入回归：

| 审核维度 | 初版思路的隐患 | 修订后的第一性原理方案 |
| :--- | :--- | :--- |
| **1. `todo-compat` 如何处理多任务更新** | OMP `TodoTool` schema 只支持单个 `op`（无批量状态迁移原语），无法将一次含 `completed + in_progress` 的 `{ todos: [...] }` 改写为单个 `op`。 | 在 `todo-compat` 中注入 `getTodoPhases` / `setTodoPhases` / `persistTodoPhases`（`in-process` 与 `rpc-entry.ts` 均已具备 live session 访问能力）：将 `{ todos: [...] }` 原子对齐并写入 `session.setTodoPhases` + `persistTodoPhases`，再将本次调用输入改写为 `{ op: 'view' }`。`TodoTool.execute({ op: 'view' })` 会直接返回包含最新 `details.phases` 的成功结果，零侵入 `node_modules` 且同时完成引擎内存、OMP 会话持久化与 Phi 事件流三处同步。 |
| **2. UI 运行终态的数据来源** | 若仅依赖 `sessionRuntimeState.lastRunOutcome`，冷启动/重载历史会话时内存态为空，重载后状态会退化。 | 在 `chatTranscriptProjection.ts` 中由纯函数 `resolveTodoRunState(messages, isGenerating)` 派生：运行中固定为 `'running'`；非运行态倒序读取最新 `RunLifecycleItem`（`completed` / `failed` / `interrupted`，孤立 `started` 视为 `interrupted`），旧无生命周期事件的会话回退检查末轮是否存在未恢复 `error`。同时保证实时流、切 Tab、重启回放 100% 一致，且天然被 `projectChatTranscript` 的 `activeRun` 变化与结构变更路径正确失效。 |
| **3. Harness 防提前结束的触发边界** | 若只要 `getTodoPhases()` 有未完成项就在每次 `onSessionStop` 强制续跑，用户在后续发无关纯问答（如“把结论翻译成中文”）时会触发多余续跑。 | 触发条件收敛为单一事实源：仅当 `todoTouchedInRun === true`（并补齐 `onToolEnd` 对 `todo` 的记录以覆盖 Cursor `todoSync`）时才检查未完成 todo。上一轮遗留的 `pending` / `in_progress` 一律不触发续跑——待办是会话级状态、续跑决策是轮次级，用“调过工具”或“后台唤醒”充当归属代理会让陈旧待办劫持后续轮次；遗留状态由模块 A 在 UI 上静态呈现。 |
| **4. 事实源收敛（奥卡姆剃刀）** | 额外发明一条新的 `todo_state_updated` 平行 IPC 通道会增加维护面，且无法修复 Cursor 未镜像本身（此时引擎 `getTodoPhases()` 也未更新）。 | 不引入冗余事件类型：本地 `TodoTool`、修订后的 `todo-compat`（`op: 'view'`）和 Cursor 已镜像 `todoSync` 全部通过权威 `details.phases` 落盘；Cursor 未镜像场景通过增强 `extractTodoSnapshotFromArgs`（`id` 优先 + 规范化 `content` 二级匹配）补齐，并明确保留 `todos: []`（`read_todos`）不覆盖现有列表的不变量。 |
| **5. 时间线卡片信息密度** | `ToolCallCard` 对 `argsPreview === ''` 的 `todo` 调用回退显示 `item.toolName`，导致界面出现重复的 `todo todo`。 | 为 `todo` 工具卡片提供专用摘要：优先展示快照进度（如 `4/5 · 已完成` / `1/4 · 进行中`），无快照时回退 `op` 名称，消除 `todo todo`。 |

---

## 2. 详细修复方案

### 模块 A：UI 执行态与计划态严格解耦（渲染层状态机）

#### A.1 状态类型定义
- **文件**：`src/renderer/src/lib/todoTypes.ts`
- 新增导出类型：
  ```ts
  export type TodoRunState = 'running' | 'completed' | 'failed' | 'interrupted'
  ```
- 在 `TodoTaskSnapshot` 上增加向后兼容的可选字段 `id?: string`（供 `merge: true` 精确匹配，不破坏任何既有序列化数据）。

#### A.2 纯函数派生运行态与标签
- **文件**：`src/renderer/src/lib/todoPanel.ts`
- 新增 `resolveTodoRunState(items: readonly ChatItem[], isGenerating: boolean): TodoRunState`：
  1. 若 `isGenerating === true`，直接返回 `'running'`；
  2. 倒序扫描 `items`：
     - 遇到第一个 `role === 'run'` 项：
       - `'completed'` → `'completed'`
       - `'failed'` → `'failed'`
       - `'interrupted'` → `'interrupted'`
       - `'started'`（非生成态却无终态，说明进程异常中断）→ `'interrupted'`
     - 若扫描到最近的 `role === 'user'` 之前仍未遇到 `role === 'run'`（极老历史会话）：若该轮存在 `role === 'error'` 返回 `'failed'`，否则返回 `'completed'`；
  3. 空列表默认返回 `'completed'`。
- 扩展 `todoPillLabel(progress: TodoProgress, runState: TodoRunState = 'running'): string`：
  - `total === 0` → `0/0`
  - `completed === total` → `${base} · ${todoStatusLabel('completed')}`（任何 `runState` 下全部完成都显示已完成）
  - 未全部完成时按 `runState` 分发：
    - `'failed'` → `${base} · ${chatCopy.failed}`（`失败` / `Failed`）
    - `'interrupted'` → `${base} · ${chatCopy.interrupted}`（`已中断` / `Interrupted`）
    - `'completed'` → `${base} · ${chatCopy.incomplete}`（`未完成` / `Incomplete`）
    - `'running'` → 保持既有逻辑 `${base} · ${todoStatusLabel(progress.currentTask?.status ?? 'blocked')}`

#### A.3 确定性二维渲染矩阵（零“假旋转”不变量）
- **文件**：`src/renderer/src/components/chat/TodoStepPanel.tsx`、`src/renderer/src/components/chat/ChatStatusDock.tsx`、`src/renderer/src/components/chat/ChatMessageList.tsx`、`src/renderer/src/features/chat/lib/chatTranscriptProjection.ts`、`src/renderer/src/features/chat/lib/chatCopy.ts`
- `ChatTranscriptProjection` 新增 `todoRunState: TodoRunState`，在 `projectFullTranscript` 中由 `resolveTodoRunState(messages, options.activeRun)` 计算，透传至 `ChatStatusDock` → `TodoPillContent` & `TodoListContent` → `TodoTaskRow`。
- 严格遵守以下视觉矩阵（复用 `src/renderer/src/icons.ts` 既有 `PhiIcons.state.*`）：

| 条件 | Pill 图标与颜色 | Pill 动画 | Pill 文案 | Popover 中原 `in_progress` 行图标与动画 |
| :--- | :--- | :--- | :--- | :--- |
| `completed === total` | `PhiIcons.entity.todo`（`success.main`） | 无 | `N/N · 已完成` | 均为已完成/已放弃静态态 |
| 未完成 + `running` + 有 `in_progress` | `PhiIcons.state.inProgress`（`primary.main`） | **旋转** | `x/N · 进行中` | `PhiIcons.state.inProgress`（`primary.main`，**旋转**） |
| 未完成 + `running` + 无 `in_progress`（`pending`/`blocked`） | `PhiIcons.entity.todo` / `PhiIcons.state.blocked` | 无 | `x/N · 待办` / `已阻塞` | 保持原静态图标 |
| 未完成 + `failed` | `PhiIcons.state.failed`（`error.main`） | **无** | `x/N · 失败` | `PhiIcons.state.failed`（`error.main`，**静态**） |
| 未完成 + `interrupted` | `PhiIcons.state.interrupted`（`warning.main`） | **无** | `x/N · 已中断` | `PhiIcons.state.interrupted`（`warning.main`，**静态**） |
| 未完成 + `completed`（run 已结束但模型未关 todo） | `PhiIcons.state.warning`（`warning.main`） | **无** | `x/N · 未完成` | `PhiIcons.state.pending`（`text.secondary`，**静态**） |

- **硬不变量**：当 `runState !== 'running'` 时，DOM 中**绝对不出现** `phi-todo-spin` 旋转动画。

#### A.4 时间线 `ToolCallCard` 消除 `todo todo`
- **文件**：`src/renderer/src/components/ToolCallCard.tsx`
- 在 `foldedToolHeadline()` 中增加 `isTodoToolName(item.toolName)` 分支：
  - 若 `item.todo` 存在且 `todoProgress(item.todo).total > 0`，展示 `todoPillLabel(todoProgress(item.todo), 'running')`（或无 `in_progress` 时的静态进度摘要）；
  - 否则尝试从 `argsJson` 读取 `op`，再回退 `item.argsPreview || item.toolName`。

---

### 模块 B：`todo-compat.ts` 完整支持非初始化 `TodoWrite` 状态迁移

- **文件**：
  - `src/main/agent/engine/phi-extension/extensions/todo-compat.ts`
  - `src/main/agent/engine/phi-extension/rpc-entry.ts`
  - `src/main/agent/engine/in-process/session-creation.ts`
  - `src/main/agent/engine/phi-extension/index.ts`
- **接口扩展**：
  ```ts
  export interface TodoCompatOptions {
    getTodoPhases?: (ctx?: unknown) => TodoPhaseLike[] | undefined
    setTodoPhases?: (phases: TodoPhaseLike[], ctx?: unknown) => void
    persistTodoPhases?: (phases: TodoPhaseLike[], ctx?: unknown) => void
  }
  ```
- **执行逻辑**：
  1. 若 `input` 为标准 OMP `{ op: ... }`，原样放行。
  2. 若 `input` 为 `{ todos: [...], merge?: boolean, phase?: string }`：
     - **情况 1（无 settled 状态且未显式 `merge: true`）**：保持现有 `rewriteTodoInput()` 行为，改写为 `{ op: 'init', phase?, items }`（若当前所有状态均为 `pending` / `in_progress` 且仅初始化）。
       - *细节修正*：若 `todos` 里某一项明确标注为 `in_progress` 而 `op: 'init'` 默认会把第一项或全部置为 `pending`，当注入了 `setTodoPhases` 时，直接通过同步路径写入精确的初始状态（保留模型指定的 `in_progress`）并改写为 `{ op: 'view' }`，避免初始化状态丢失。
     - **情况 2（包含 `completed` / `abandoned` / `blocked` 或 `merge === true`）**：
       - 若注入了 `setTodoPhases`：
         - 读取 `existing = getTodoPhases?.(ctx) ?? []`；
         - 归一化并合并/替换生成 `nextPhases`（支持 `cancelled`/`canceled` → `abandoned`；`merge: true` 时保留既有 phase 分组，按 `id` / 精确 `content` / 规范化 `content` 更新状态与 `blocker`；非 `merge` 时按既有 task 所属 phase 归位、新任务归入目标 phase）；
         - 调用 `setTodoPhases(nextPhases, ctx)` 与 `persistTodoPhases?.(nextPhases, ctx)`；
         - 返回 `{ input: { op: 'view' } }`，让 OMP `TodoTool.execute()` 直接返回带完整 `details.phases` 的成功结果。
       - 若未注入回调（例如纯静态单测调用无参 `createTodoCompatExtension()`）：保持向后兼容，仅重写纯初始 `init`。
- **双模式接线**：
  - **RPC 模式（`rpc-entry.ts`）**：通过已有的 `resolveLiveSession(ctx)` 接入 `getTodoPhases`、`setTodoPhases`、`sessionManager.appendCustomEntry('todo_edit', { phases })`（与 `@oh-my-pi/pi-coding-agent/src/sdk.ts:2383` 的 `USER_TODO_EDIT_CUSTOM_TYPE` 保持一致，验证常量值后再写入）。
  - **In-Process 模式（`session-creation.ts`）**：通过已有的 `parentRef.current?.session` 接入同类回调。

---

### 模块 C：Cursor 未镜像 `todo` 回退合并增强

- **文件**：`src/renderer/src/lib/todoPanel.ts`、`src/main/agent/session/session-event-payload-projection.ts`
- **增强点**：
  1. `parseTodoArgEntry()` 保留可选 `id`（字符串非空时记录 `id`）及 `status` / `blocker` 归一化；
  2. `mergeTodoTasksIntoSnapshot()` 在 `merge: true` 时实现三级匹配策略：
     - 优先级 1：按 `task.id` 精确匹配（若双方均有 `id`）；
     - 优先级 2：按 `task.content` 精确匹配；
     - 优先级 3：按规范化 key（`content.trim().replace(/\s+/g, ' ').toLowerCase()`）匹配，匹配命中时同步更新 `status`、`blocker` 与最新 `content`；
  3. 保护不变量：
     - `args.todos` 为空数组 `[]`（典型为 Cursor `read_todos` 的展示参数）时继续返回 `undefined`，绝不清空现有 todo；
     - `isError === true` 的 `todo` 调用绝不伪造或覆盖快照；
  4. `todoToolDetailsFromResult()` 在主进程持久化 `details.phases` 时透传可选 `id`（若存在），保证重载回放与实时状态完全一致。

---

### 模块 D：`execution-harness.ts` 覆盖 Cursor 与失败后继续盲区

- **文件**：`src/main/agent/engine/phi-extension/extensions/execution-harness.ts`
- **修改点**：
  1. 在 `onToolEnd(event)` 中，若 `event.toolName === 'todo'` 且 `!event.isError`，将 `this.todoTouchedInRun = true`（补齐 Cursor `todoSync` 不发 `tool_execution_start` 的漏记）；
  2. 在 `resolveIncompleteTodos(ctx)` 中以“本轮是否触碰过 todo”为唯一触发条件：
     - `todoTouchedInRun === false` 时直接返回 `[]`，不读取权威 `phases`；
     - `todoTouchedInRun === true` 且存在 `this.getTodoPhases` 时，返回 `extractIncompleteTodosFromToolResult({ phases: this.getTodoPhases(ctx) })`，否则回退到本轮跟踪的 `this.incompleteTodos`；
     - 上一轮遗留的未完成项（失败/中断后重试、后台唤醒轮、纯对话追问）一律不触发续跑，遗留状态由模块 A 静态呈现。

---

## 3. 分阶段实施顺序

1. **Step 1（核心状态机与 UI 解耦）**：实现 `TodoRunState`、`resolveTodoRunState`、`todoPillLabel`、`ChatTranscriptProjection`、`ChatMessageList`、`ChatStatusDock`、`TodoStepPanel`、`ToolCallCard` 及中英文文案。
2. **Step 2（Cursor 回退合并增强）**：升级 `todoPanel.ts` 的 `id` + 规范化 `content` 合并逻辑与 `session-event-payload-projection.ts`。
3. **Step 3（`todo-compat` 完整状态迁移 + 双模式接线）**：升级 `todo-compat.ts` 并在 `rpc-entry.ts` / `session-creation.ts` 接入 `getTodoPhases` / `setTodoPhases` / `persistTodoPhases`。
4. **Step 4（`execution-harness` 盲区修复）**：补齐 `onToolEnd` 与 `resolveIncompleteTodos` 的精准条件。
5. **Step 5（自动化测试 + 静态门禁 + 交互式 UI 验收）**：逐项验证后提交。

---

## 4. 验收标准（Acceptance Criteria）

### 4.1 单元测试（`tests/todo-panel.test.ts` 及相关 harness 测试）

必须全部通过且覆盖以下 12 项核心用例：

1. **运行中正常旋转**：`runState === 'running'` 且存在 `in_progress` 任务 → Pill 与对应行显示 `PhiIcons.state.inProgress` 且带 `phi-todo-spin` 动画，文案为 `x/N · 进行中` / `x/N · In progress`。
2. **失败后停止旋转并展示错误态**：`run_failed` 后 `isGenerating === false` → `resolveTodoRunState` 返回 `'failed'`；Pill 与原 `in_progress` 行均**无 `phi-todo-spin`**，切换为 `PhiIcons.state.failed`（`error.main`），文案为 `x/N · 失败` / `x/N · Failed`。
3. **中断后停止旋转并展示中断态**：`run_interrupted`（或孤立 `run_started` 且 `!isGenerating`）→ `resolveTodoRunState` 返回 `'interrupted'`；**无 `phi-todo-spin`**，切换为 `PhiIcons.state.interrupted`（`warning.main`），文案为 `x/N · 已中断` / `x/N · Interrupted`。
4. **正常结束但遗留未完成项**：`run_completed` 且 `!isGenerating`，快照仍停在 `2/3 · in_progress` → **无 `phi-todo-spin`**，显示静态 `x/N · 未完成` / `x/N · Incomplete`，不再误导性转圈。
5. **全部完成不受 run 终态干扰**：`completed === total` → 始终显示绿色完成态 `N/N · 已完成` / `N/N · Completed`。
6. **失败后发 `继续` 重启运行态**：旧 run 失败 → 新 run `isGenerating === true` → 恢复 `'running'` 正常旋转；新 run 完成后若全部关闭显示 `3/3 · 已完成`，若未关闭显示静态 `2/3 · 未完成`。
7. **历史会话重载一致性**：通过 `chatItemsFromSessionMessages` 恢复含 `run_failed` / `run_interrupted` / `run_completed` 的历史消息后，`resolveTodoRunState` 与实时流结果 100% 一致。
8. **`todo-compat` 完整状态推进**：连续调用 `todo({ todos: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }] })` → `todo({ todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }] })` → `todo({ todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'completed' }] })`，`session.getTodoPhases()` 依次推进至 `2/2 · completed`，改写输出 `{ op: 'view' }`，`persistTodoPhases` 同步被调用，零 schema 报错。
9. **Cursor 未镜像 `merge: true` 增强合并**：无 `details.phases`（`"Todo snapshot not mirrored"`）时，按 `id` 匹配、按空白/大小写变化后的 `content` 匹配均能正确更新既有任务状态而不产生重复条目；`todos: []`（`read_todos`）不清空列表；`isError: true` 不污染快照。
10. **时间线卡片摘要**：`ToolCallCard` 渲染 `todo` 调用时不再出现 `todo todo`，正确展示进度摘要。
11. **`execution-harness` Cursor 与续跑覆盖**：
    - 仅收到 `tool_execution_end(toolName: 'todo')`（无 `tool_execution_start`）时，`onSessionStop` 能正确识别未完成 todo；
    - 新 run 含工具调用但未触碰 `todo`，且 `getTodoPhases()` 仍有遗留 `pending` / `in_progress` 项时，`onSessionStop` **不**触发续跑；
    - 后台唤醒轮（`<phi_agent_run_finished>`，0 工具调用）未触碰 `todo` 时，`onSessionStop` **不**触发续跑；
    - 新 run 无工具调用且未触碰 `todo`（纯对话追问）时，`onSessionStop` **不**误触发续跑。
12. **无障碍与减少动效**：所有状态图标具备正确的 `aria-label`，且 `prefers-reduced-motion` 下无异常动画。

### 4.2 静态检查与架构门禁

- `npx tsc --noEmit -p tsconfig.node.json` 通过（0 error）
- `npx tsc --noEmit -p tsconfig.web.json` 通过（0 error）
- `node scripts/check-frontend-boundaries.mjs` 通过（0 violation）
- 变更文件的 ESLint 检查通过（0 error / 0 warning）
- 全量相关单元测试通过（`tests/todo-panel.test.ts`、`tests/execution-harness*.test.ts`、`tests/chat-transcript-projection*.test.ts` 等）

### 4.3 交互式 UI 验收标准

在真实渲染环境中验证以下 5 个场景的视觉与交互（含中/英文切换、亮/暗主题、Popover 展开）：

1. **运行中**：底部 Pill 旋转显示 `1/4 · 进行中`，展开列表第 2 项旋转；
2. **失败停止**：触发 `run_failed` 后，Pill 与列表第 2 项立即停止旋转，切换为红色失败图标 + `1/4 · 失败`；
3. **中断停止**：触发 `run_interrupted` 后，Pill 与列表第 2 项立即停止旋转，切换为警告色中断图标 + `1/4 · 已中断`；
4. **正常结束但未关完 Todo**：触发 `run_completed` 后，若停在 `2/3`，Pill 与列表立即停止旋转，显示静态 `2/3 · 未完成`；
5. **正常全部完成 + 时间线卡片**：所有任务完成时 Pill 显示绿色 `4/4 · 已完成`，时间线中 `todo` 工具卡片显示进度摘要而非 `todo todo`，且刷新/切换会话后状态完全一致。
