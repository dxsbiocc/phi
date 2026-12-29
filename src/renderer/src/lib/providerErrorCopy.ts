import { defineCopy } from './i18n'

export const providerErrorCopy = defineCopy(
  {
    requestFailed: 'Request failed',
    notebookEmptyTitle: 'No notebook cell to insert',
    notebookEmptyBody:
      'The model response could not be converted to a notebook cell. Review the original response excerpt and try again.',
    cursorLimitTitle: 'Cursor usage limit reached',
    cursorLimitBody:
      'Cursor reached this account’s model usage limit and marked the request as non-retryable. Switch models or adjust the Spend Limit in your Cursor account.',
    billingTitle: 'Insufficient account balance',
    billingTitleForProvider: (provider: string) => `Insufficient balance for ${provider}`,
    billingBody:
      'The API account has insufficient balance or an outstanding bill. Add credit or check billing in the provider console, or switch to another model.',
    rateLimitTitle: 'Too many requests',
    rateLimitTitleForProvider: (provider: string) => `${provider} rate limit reached`,
    rateLimitBody:
      'The provider is rate limiting requests. Wait a moment and try again, or switch to a model or API account with a higher limit.',
    authenticationTitle: 'Invalid API key or authentication failed',
    authenticationTitleForProvider: (provider: string) => `${provider} authentication failed`,
    authenticationBody:
      'The provider could not authenticate the request. Update its API key and make sure the credentials allow model requests for that provider.',
    configureProvider: 'Open provider settings',
    cursorTransportTitle: 'Cursor HTTP/2 connection failed',
    cursorTransportBody:
      'Cursor may be signed in, but its model connection could not establish HTTP/2. Phi uses a local bridge; if the problem continues, check your network proxy and try again.',
    configurationTitle: 'Provider needs attention',
    configurationTitleForProvider: (provider: string) => `${provider} needs attention`,
    configurationBody:
      'No provider, model or credentials are available for this request. Check your provider settings and try again.',
    contextLengthTitle: 'Context length exceeded',
    contextLengthBody:
      'The conversation or prompt exceeds this model’s context window. Compact the conversation, start a new session, or switch to a model with a larger context window.',
    serviceUnavailableTitle: 'Model service temporarily unavailable',
    serviceUnavailableTitleForProvider: (provider: string) =>
      `${provider} service temporarily unavailable`,
    serviceUnavailableBody:
      'The model provider returned a temporary server error or is overloaded. Wait a moment and retry, or switch to another model.',
    networkTitle: 'Model connection failed',
    networkTitleForProvider: (provider: string) => `Connection to ${provider} failed`,
    networkBody:
      'The connection to the model provider was interrupted or timed out. Check your network or proxy settings and try again.',
    requestFailedBody:
      'The model request did not complete. Retry the request, switch models, or check your provider settings.',
    showTechnicalDetails: 'Show technical details',
    hideTechnicalDetails: 'Hide technical details',
    otherKernelTitle: 'Another Phi is using this chat',
    olderKernelBusyBody:
      'After an update, the previous version on the server is still running a task in this chat. It stops within 10 minutes after that task ends; send the message again then.',
    otherKernelBody:
      'Another Phi on this server is using this chat, for example Phi on another computer. Close it there, or wait a few minutes and try again.',
    kernelRestartedTitle: 'Execution kernel restarted',
    kernelRestartedBody:
      'The Phi kernel process restarted during this run (for example, due to server memory pressure / OOM or an unexpected exit), so the in-flight result could not be confirmed. Check server resources or recent outputs and retry.',
    remoteConnectionTitle: 'Remote server connection lost',
    remoteConnectionBody:
      'The SSH connection to the remote server was interrupted during this run, so the in-flight result could not be confirmed. Check your network and server connection, verify any recent outputs on the server, and retry.',
    environmentBindingTitle: 'Specialist environment not ready',
    environmentBindingBody:
      'The specialist could not bind its required managed environment before starting. Review the details below, approve or prepare the environment, and try again.',
    localDatabaseLockedTitle: 'Local database is busy',
    localDatabaseLockedBody:
      'Phi’s local storage is currently busy or locked by another process. Wait a moment and retry.',
    localDatabaseTitle: 'Local database error',
    localDatabaseBody:
      'Phi hit a local storage error before completing this run. This is not a model or provider issue. Review the technical details below, restart Phi, and try again.',
    thinkingLoopTitle: 'Reasoning loop interrupted',
    thinkingLoopBody:
      'The model remained in repetitive or overly long internal reasoning across automatic recovery attempts without emitting a tool call or visible reply. Aborted reasoning turns were rolled back to protect context; send "continue", specify the next tool/step explicitly, or lower the thinking level and retry.',
    outputLengthLimitTitle: 'Output length limit reached',
    outputLengthLimitBody:
      'The model hit its per-turn output token limit (max_tokens) and exhausted automatic continuations. Send "continue" to resume from where it stopped, or raise max output tokens in model settings.',
    unexpectedAbortTitle: 'Response interrupted',
    unexpectedAbortBody:
      'The model stream ended unexpectedly before completing the current task. Send "continue" or retry the request.'
  },
  {
    requestFailed: '请求失败',
    notebookEmptyTitle: '没有可插入的 notebook cell',
    notebookEmptyBody: '模型返回内容未能转换成 notebook cell。请查看原始返回片段后重试。',
    cursorLimitTitle: 'Cursor 用量上限已用尽',
    cursorLimitBody:
      'Cursor 已达到当前账户的模型用量上限，并标记此次请求不可重试。请切换模型，或在 Cursor 账户中调整 Spend Limit。',
    billingTitle: '账户余额不足',
    billingTitleForProvider: (provider: string) => `${provider} 账户余额不足`,
    billingBody:
      '检测到 API 账户余额不足或欠费。请到对应 Provider 控制台充值或检查账单后重试，或切换其他可用模型。',
    rateLimitTitle: '请求太频繁',
    rateLimitTitleForProvider: (provider: string) => `${provider} 请求触发限流`,
    rateLimitBody:
      'Provider 当前触发了速率限制。请稍等片刻后重试，或切换到限额更高的模型/API 账户。',
    authenticationTitle: 'API Key 无效或认证失败',
    authenticationTitleForProvider: (provider: string) => `${provider} 认证失败`,
    authenticationBody:
      'Provider 返回认证失败。请重新配置对应 Provider 的 API Key，并确认使用的是该 Provider 的模型调用凭据。',
    configureProvider: '去配置 Provider',
    cursorTransportTitle: 'Cursor HTTP/2 连接失败',
    cursorTransportBody:
      'Cursor 登录状态可能正常，但模型运行通道未能建立 HTTP/2 连接。Phi 会使用本机桥接；若仍失败，请检查网络代理后重试。',
    configurationTitle: 'Provider 需要处理',
    configurationTitleForProvider: (provider: string) => `${provider} 需要处理`,
    configurationBody: '当前请求没有可用的 Provider、模型或凭据。请检查 Provider 后重试。',
    contextLengthTitle: '上下文长度超出限制',
    contextLengthBody:
      '当前对话或输入内容超出了该模型的上下文窗口限制。请压缩上下文、开启新会话，或切换到支持更长上下文的模型。',
    serviceUnavailableTitle: '模型服务暂时不可用',
    serviceUnavailableTitleForProvider: (provider: string) => `${provider} 服务暂时不可用`,
    serviceUnavailableBody:
      '上游模型服务返回临时异常或当前过载。请稍后重试，或切换到其他可用模型。',
    networkTitle: '模型服务连接失败',
    networkTitleForProvider: (provider: string) => `连接 ${provider} 失败`,
    networkBody: '连接模型服务时发生中断或超时。请检查当前网络或代理设置后重试。',
    requestFailedBody: '模型请求未能完成。请稍后重试、切换其他模型，或检查 Provider 设置。',
    showTechnicalDetails: '查看技术详情',
    hideTechnicalDetails: '收起技术详情',
    otherKernelTitle: '另一个 Phi 正在使用此会话',
    olderKernelBusyBody:
      '更新后，服务器上的旧版本还在为此会话执行任务。该任务结束后 10 分钟内它会退出，届时重新发送即可。',
    otherKernelBody:
      '服务器上另一个 Phi（例如另一台电脑上的 Phi）正在使用此会话。请在那边关闭，或等几分钟后重试。',
    kernelRestartedTitle: '执行内核已重启',
    kernelRestartedBody:
      '本次运行期间 Phi 内核进程发生重启（常见原因为服务器内存不足 / OOM 或进程异常退出），原任务结果无法确认。请检查服务器资源或已有输出后重试。',
    remoteConnectionTitle: '远程服务器连接中断',
    remoteConnectionBody:
      '本次运行期间与远程服务器的 SSH 连接中断，任务结果无法确认。请检查网络和服务器连接，确认服务器上的最新输出后重试。',
    environmentBindingTitle: '子智能体运行环境未就绪',
    environmentBindingBody:
      '子智能体启动前未能绑定所需的托管环境。请查看下方详情，确认或准备好对应环境后重试。',
    localDatabaseLockedTitle: '本地数据库正忙',
    localDatabaseLockedBody:
      'Phi 的本地存储当前被占用或锁定，并非模型或 Provider 连接问题。请稍候片刻后重试。',
    localDatabaseTitle: '本地数据库错误',
    localDatabaseBody:
      'Phi 在本次运行前遇到了本地存储错误，并非模型或 Provider 连接问题。请查看下方技术详情，重启 Phi 后重试。',
    thinkingLoopTitle: '思考循环已中断',
    thinkingLoopBody:
      '模型在连续自动恢复后仍陷入重复或超长内部思考，未能产出工具调用或可见回复（并非 Provider 连接异常）。无效思考已回滚以保护上下文；可直接发送“继续”、明确指定下一步工具（如调用 Wrapper），或调低思考挡位后重试。',
    outputLengthLimitTitle: '输出达到长度上限',
    outputLengthLimitBody:
      '单轮模型输出达到最大 Token 限制（max_tokens）且自动续写已达上限。请发送“继续”从断点接着完成，或在模型设置中调高单轮最大输出长度。',
    unexpectedAbortTitle: '响应意外中断',
    unexpectedAbortBody: '模型流式生成在完成当前任务前意外中断。请发送“继续”或重试当前请求。'
  }
)
