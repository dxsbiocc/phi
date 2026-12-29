import { defineCopy } from '../../../lib/i18n'

export const providerManagementUi = defineCopy(
  {
    enabled: 'Enabled',
    disabled: 'Disabled',
    chat: 'Chat',
    decision: 'Decision · JEV',
    localCustom: 'Local / Custom',
    providerSwitch: (name: string) => `Enable ${name} provider`,
    modelSwitch: (name: string) => `Enable ${name} model`,
    models: (count: number) => `Models (${count})`,
    search: 'Search models',
    noModels: 'No models available',
    noMatches: 'No matching models',
    loading: 'Loading model availability…',
    retry: 'Retry',
    loadFailed: 'Could not load model availability',
    saveFailed: 'Could not change model availability',
    disabledHelp:
      'Credentials are kept. Changes affect new tasks and model selections; requests already running are not cancelled.',
    credentials: 'Provider credentials are not configured',
    providerOff: 'Enable this provider to use its models.',
    authFailed: 'Could not refresh provider status',
    creditsBalance: (remaining: string) => `Credits: ${remaining}`,
    creditsBalanceWithLimit: (remaining: string, limit: string) =>
      `Credits: ${remaining} / ${limit}`,
    creditsExhausted: 'Credits exhausted',
    creditsExpiry: (date: string) => `Expires ${date}`,
    usageAccount: (account: string) => `Account: ${account}`,
    usageMoreItems: (count: number) => `+${count} more packages`,
    confirmAndContinue: 'Confirm and continue'
  },
  {
    enabled: '已启用',
    disabled: '已停用',
    chat: '对话',
    decision: '决策 · JEV',
    localCustom: '本地 / 自定义',
    providerSwitch: (name: string) => `启用 ${name} 提供商`,
    modelSwitch: (name: string) => `启用 ${name} 模型`,
    models: (count: number) => `模型（${count}）`,
    search: '搜索模型',
    noModels: '暂无可用模型',
    noMatches: '没有匹配的模型',
    loading: '正在加载模型启用状态…',
    retry: '重试',
    loadFailed: '无法加载模型启用状态',
    saveFailed: '无法更改模型启用状态',
    disabledHelp: '保留凭据，对新任务和后续模型选择生效；不取消已在进行的请求。',
    credentials: '尚未配置提供商凭据',
    providerOff: '启用此提供商后即可使用其模型。',
    authFailed: '无法刷新提供商状态',
    creditsBalance: (remaining: string) => `积分余额：${remaining}`,
    creditsBalanceWithLimit: (remaining: string, limit: string) =>
      `积分余额：${remaining} / ${limit}`,
    creditsExhausted: '积分已用尽',
    creditsExpiry: (date: string) => `最近到期：${date}`,
    usageAccount: (account: string) => `账号：${account}`,
    usageMoreItems: (count: number) => `另有 ${count} 个资源包`,
    confirmAndContinue: '确认并继续'
  }
)
