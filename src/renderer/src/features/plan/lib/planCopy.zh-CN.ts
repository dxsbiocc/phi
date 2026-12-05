import type { HypothesisOrigin, HypothesisVerdictStatus } from '../../../../../shared/planRunTypes'
import type { planEnglish } from './planCopy.en'

export const planChinese = {
  sessionModeMenuLabel: '工作模式',
  chooseSessionMode: (label: string) => `选择工作模式：${label}`,
  sessionModeAuto: '自动',
  sessionModeAutoDescription: '由智能体判断直接执行，还是先规划。',
  sessionModeAsk: '询问',
  sessionModeAskDescription: '运行命令或修改文件前，会请你批准。',
  sessionModePlan: '计划',
  sessionModePlanDescription: '只读调研并提交计划，批准后再执行。',
  sessionModePlanExecute: '规划并执行',
  sessionModePlanExecuteDescription: '规划独立步骤，批准后由执行器调度。',
  sessionModeFull: '完全访问',
  sessionModeFullDescription: '直接执行且无需审批，请谨慎使用。',
  agentSelectedPlan: (execute: boolean, reason: string) =>
    `智能体选择了：${execute ? '规划并执行' : '计划'} — ${reason}`,
  goal: '目标',
  researchQuestion: '研究问题',
  finalDeliverables: '最终交付文件',
  progress: (completed: number, total: number) => `${completed}/${total} 完成`,
  runStatus: (status: 'running' | 'paused' | 'completed' | 'stopped') =>
    ({ running: '运行中', paused: '已暂停', completed: '已完成', stopped: '已停止' })[status],
  stepStatus: (
    status:
      | 'pending'
      | 'launching'
      | 'running'
      | 'unknown'
      | 'done'
      | 'failed'
      | 'skipped'
      | 'cancelled'
      | 'interrupted'
  ) =>
    ({
      pending: '待执行',
      launching: '正在启动智能体',
      running: '执行中',
      unknown: '启动状态未确认',
      done: '已完成',
      failed: '失败',
      skipped: '已跳过',
      cancelled: '已取消',
      interrupted: '已中断'
    })[status],
  unknownStepExplanation: '智能体可能仍在运行。确认安全前，不能重试、跳过、重新规划或停止。',
  missingInputs: (inputs: string) => `需要补充：${inputs}`,
  listSeparator: '、',
  accessRead: '读',
  capabilityLabel: (
    cap: 'read' | 'compute' | 'write',
    enabled: boolean,
    editable: boolean,
    canWrite: boolean
  ) => {
    const detail =
      cap === 'read'
        ? '读取获准文件（必选）'
        : cap === 'compute'
          ? canWrite
            ? '计算：脚本与受限探查（遵循工具审批）'
            : '计算：仅限受控探查'
          : '写入或编辑工作区文件（遵循工具审批；计划内独占运行）'
    return `${detail} · ${enabled ? '已启用' : '已禁用'}${editable ? (enabled ? ' · 点击禁用' : ' · 点击启用') : ''}`
  },
  capabilityAuditNotice: 'Phi 将重新验证权限修改。独立审计或步骤关系变更时，执行前需再次确认。',
  accessWrite: '写',
  accessToggleToWrite: '只读探查 · 点击允许执行脚本/命令并写入工作区（在本计划内独占运行）',
  accessOverriddenToWrite: '已手动开启执行与写入权限（在本计划内独占运行）· 点击还原为只读',
  accessToggleToRead: '可写执行 · 点击收紧为只读探查',
  accessOverriddenToRead: '已手动收紧为只读探查 · 点击还原为可写',
  accessDowngradeBlockedAlert:
    '步骤 {step}（{title}）声明了输出文件，直接锁为只读会导致校验或执行失败。',
  accessDowngradeFillNoteAction: '填入修订说明',
  accessDowngradeRevisionTemplate: '请将步骤 {step}（{title}）调整为不产出文件的只读探查步骤。',
  attempts: (count: number) => `尝试 ${count} 次`,
  pause: '暂停',
  resume: '继续',
  stopPlan: '停止整个计划',
  retry: '重试',
  skip: '跳过',
  replanRemaining: '重新规划剩余步骤',
  replanSendFailed: '无法发送重新规划请求。请在当前会话中重试。',
  replanCancelFailed:
    '无法清除待处理的重新规划请求。如果请求已出现在聊天中，请在那里继续；否则请重试取消，再重新规划。',
  planErrorWaitTurnBeforeReplan: '当前对话仍在运行或审阅中，请等待完成或先点击停止后再重新规划。',
  planErrorMustBePaused: '计划必须完全暂停后才能重新规划。',
  planErrorOperationInProgress: '当前已有计划操作正在进行中，请等待完成后再试。',
  planErrorReplanLimitReached: '已达到该计划的最大重新规划次数上限。',
  planErrorUnknownLaunch: '存在启动状态未确认的远程步骤，请先确认安全后再重新规划。',
  planErrorInternalFallback: '当前状态暂不支持该计划操作，请等待运行停止或刷新后重试。',
  retryCancellation: '重试取消',
  confirmStopTitle: '停止这个计划？',
  confirmStopBody: '停止整个计划后无法撤销。',
  confirmSkipTitle: '跳过这一步？',
  confirmSkipBody: '跳过这一步后无法撤销。依赖它的步骤可能在缺少该结果的情况下继续。',
  confirmRetryTitle: '重试这个写入步骤？',
  confirmRetryBody: '这一步可能已经修改文件。再次执行前请先检查工作区。',
  confirm: '确认',
  cancel: '取消',
  report: '报告',
  error: '错误',
  loading: '正在加载…',
  loadFailed: '无法加载计划详情。',
  planRunCompleted: (goal: string) => `计划已完成：${goal}`,
  planRunStopped: (goal: string) => `计划已停止：${goal}`,
  expandStep: (title: string) => `展开步骤“${title}”`,
  collapseStep: (title: string) => `收起步骤“${title}”`,
  openStepSession: '查看步骤会话',
  collapseSummary: '收起计划摘要',
  expandSummary: '展开计划摘要',
  awaitingReview: '等待评审',
  approvedToExecute: '已批准执行',
  approvalRequested: '已记录用户批准（此评审记录不代表已开始执行）',
  changesRequested: '需要修改',
  cancelled: '已取消',
  planReviewHistory: '计划评审记录',
  viewPlanDetails: '查看计划详情',
  plan: '计划 ·',
  revisionNotes: '修改意见：',
  planAwaitingReview: '计划等待评审',
  planAwaitingReviewTitle: '计划等待评审 ·',
  completedReplanStepsLocked: '已启动过的历史步骤已锁定，仅可编辑剩余步骤。',
  replanImpactWarningTitle: '批准此修订计划将先终止受影响的并行步骤',
  replanImpactAffectedSteps: (steps: string) => `将先终止：${steps}`,
  replanImpactPreservedSteps: (steps: string) => `不受影响（继续运行）：${steps}`,
  replanImpactPreservedOnly: (steps: string) =>
    `以下正在运行的并行步骤不受影响，批准后将继续执行：${steps}`,
  revisionPlaceholder: '需要修改时，写下调整意见',
  planRevisionNotes: '计划修改意见',
  revisePlan: '修改',
  approveAndStartExecution: '批准',
  read: '读',
  write: '写',
  dependencies: (stepNumbers: string) => `依赖第 ${stepNumbers} 步`,
  agent: (name: string) => `智能体：${name}`,
  stepDetails: '说明与完成标准',
  expandStepDetails: (title: string) => `展开“${title}”的说明与完成标准`,
  instructions: '说明',
  acceptanceCriteria: '完成标准',
  objectiveChecks: '客观验收项',
  inputContracts: '科学输入合同',
  checkFileExists: (path: string) => `文件存在：${path}`,
  checkNonEmptyFile: (path: string) => `非空文件：${path}`,
  checkJsonValid: (path: string) => `合法 JSON：${path}`,
  checkTableSchema: (path: string, details: string) =>
    details ? `表格结构（${details}）：${path}` : `表格结构：${path}`,
  contractExpectedReference: (assembly: string) => `参考基因组 = ${assembly}`,
  contractMatchReference: (peer: string) => `参考基因组与 ${peer} 一致`,
  contractMatrixSemantics: (semantics: string) => `矩阵语义 ∈ [${semantics}]`,
  contractMatchSamples: (peer: string) => `样本集合与 ${peer} 一致`,
  contractDonorMapping: '需要供体映射',
  literatureReviewPerformed: '文献调研（已执行）',
  literatureReviewSkipped: '文献调研（已跳过）',
  literatureVerified: '引文已核验',
  literatureUnverifiedOffline: '引文离线未核验',
  literatureSources: (sources: string) => `检索来源：${sources}`,
  literatureSynthesis: (synthesis: string) => `主题综合：${synthesis}`,
  hypotheses: '研究假设',
  hypothesisSelected: '已选定',
  hypothesisCandidate: '候选',
  hypothesisStatisticalUnit: (unit: string) => `统计独立单位：${unit}`,
  hypothesisMechanism: (mechanism: string) => `机制：${mechanism}`,
  hypothesisPrediction: (prediction: string) => `预测：${prediction}`,
  hypothesisTestCriteria: (criteria: string) => `验证标准：${criteria}`,
  hypothesisFalsification: (criteria: string) => `证伪标准：${criteria}`,
  hypothesisConfounders: (confounders: string) => `混杂/控制：${confounders}`,
  testsHypotheses: (ids: string) => `验证假设：${ids}`,
  auditCleanLabel: '预检通过',
  auditAttentionLabel: (count: number) => `预检发现 ${count} 项提醒`,
  auditHighRiskLabel: (critical: number, warnings: number) =>
    warnings > 0
      ? `预检发现 ${critical} 项严重 · ${warnings} 项提醒`
      : `预检发现 ${critical} 项严重问题`,
  runIndependentAudit: '启动独立审计',
  runIndependentAuditHint: '委派只读专家 ScientificAudit 独立核查结论与产物',
  roundBadge: (round: number) => `第 ${round} 轮`,
  hypothesisSteeringTitle: '下一轮假设转向',
  hypothesisSteeringSubtitle: '查看假设结论、改写或新增假设，或让 AI 提出候选分支',
  hypothesisVerdict: (verdict: HypothesisVerdictStatus | 'untested') =>
    ({
      supported: '已支持',
      refuted: '已证伪',
      inconclusive: '未定论',
      blocked_by_qc: 'QC 阻断',
      untested: '未检验'
    })[verdict],
  hypothesisOrigin: (origin: HypothesisOrigin) =>
    ({
      initial: '初始',
      agent_proposed: 'AI 提议',
      user_edited: '人工改写',
      user_custom: '自定义'
    })[origin],
  proposeNextRoundBranches: '生成候选下轮分支',
  startNextRound: (nextRound: number) => `开启第 ${nextRound} 轮`,
  addCustomHypothesis: '添加自定义假设',
  customHypothesisPlaceholder: '输入新的可检验假设…',
  falsificationPlaceholder: '可选：证伪标准…',
  addHypothesisAction: '添加',
  archiveToEmpiricalMemory: '归档已验证结论',
  archivedToEmpiricalMemory: (count: number) => `已归档 ${count} 条结论到项目记忆`,
  archiveMemoryFailed: '归档到项目记忆失败。'
} satisfies typeof planEnglish
