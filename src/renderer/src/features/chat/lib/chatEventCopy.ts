import { defineCopy } from '../../../lib/i18n'

/** App-generated event notices only; service diagnostics and user messages stay verbatim. */
export const chatEventCopy = defineCopy(
  {
    interruptedByRestart: 'The previous run was interrupted when the app restarted.',
    interrupted: 'The run was interrupted.',
    runFailed: 'The run failed.',
    remoteOmpDownloadHttpFailed: (status?: number, attempts?: number) =>
      `Remote runtime download failed${status ? ` with HTTP ${status}` : ''}${attempts ? ` after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` : ''}. Follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.`,
    remoteOmpDownloadStalled: (stallMs?: number, attempts?: number) =>
      `Remote runtime download stalled${stallMs ? ` for ${stallMs} ms` : ''} without receiving data${attempts ? ` after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` : ''}. Follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.`,
    remoteOmpDownloadNetworkFailed: (attempts?: number) =>
      `Remote runtime download did not complete because the network connection ended${attempts ? ` after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` : ''}. Follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.`,
    remoteOmpDownloadInvalidResponse: (attempts?: number) =>
      `Remote runtime download received an invalid response${attempts ? ` after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` : ''}. Follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.`,
    remoteOmpDownloadFailed:
      'Remote runtime download did not complete. Check the network, or follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.',
    remoteOmpHashMismatch:
      'The downloaded remote runtime checksum does not match the pinned release manifest. Follow docs/runtime/remote-omp-preseed.md to preseed the pinned runtime, then retry.',
    remoteKernelUploadFailed:
      'The remote runtime component upload was interrupted. Phi kept the confirmed bytes; retry the prompt to resume the upload.',
    noticeTitle: {
      run_interrupted: 'Run interrupted',
      remote_run_stopped: 'Previous remote run stopped',
      tool_policy_denied: 'Action blocked by security policy',
      runtime_failure: 'Runtime error',
      mcp_servers_skipped: 'Some connectors are unavailable',
      remote_skill_sync_failed: 'Some remote Skills were not synced',
      context_maintenance: 'Context maintenance notice',
      continuation_paused: 'Automatic continuation paused',
      model_fallback: 'Switching to a fallback model',
      model_migrated: 'Model switched',
      warning: 'Notice',
      error: 'Error'
    } as Record<string, string>,
    titleDetailSeparator: ': ',
    noticeLevel: { info: 'Info', warning: 'Warning', error: 'Error' },
    remoteRunStopped: 'Stopped the unfinished previous remote run.',
    mcpLocalSkipped: (names: string) =>
      `Local connectors ${names} are unavailable in remote projects (they can only run on this Mac).`,
    mcpOthersSkipped: (list: string) => `Connectors not enabled for this conversation: ${list}.`,
    mcpReason: {
      unavailable: 'not found',
      stdio_not_allowed: 'local only',
      env_not_ready: 'environment not ready',
      profile_changed: 'configuration changed',
      missing_key: 'missing key',
      not_connected: 'not connected'
    } as Record<string, string>,
    mcpOther: (name: string, reason: string) => `${name} (${reason})`,
    mcpMore: (count: number) => `${count} more connectors are not listed.`,
    remoteSkillsNotUploaded: (names: string) => `These Skills could not be uploaded: ${names}.`,
    remoteSkillFailuresOmitted: (count: number) => `Other Skills not uploaded: ${count}.`,
    remoteProjectSkillScanFailed: 'Phi could not check Skills in the server project.',
    listSeparator: ', ',
    requestFailed: 'Request failed',
    contextCompacted:
      'Context compacted. Earlier content was summarized for the model; visible conversation history is preserved.',
    compactionFailure: (detail: string) =>
      `Context compaction failed${detail ? `: ${detail}` : ''}`,
    imagesRemoved: (count: string) =>
      `The SDK removed ${count} historical images from model context to continue compaction; the images remain available in conversation history.`,
    maintenanceNotice: (detail: string) => `SDK context maintenance notice: ${detail}`,
    continuationFailureLimit: (count: number) =>
      `Background tasks failed ${count} times in a row. Phi paused automatic continuation — review the results and reply to continue.`,
    continuationTotalLimit: (limit: number) =>
      `Automatic continuation reached the limit of ${limit} wake-ups. Background tasks have finished — reply to continue.`,
    previousModel: 'Previous model',
    availableModel: 'Available model',
    modelFallback: (from: string, to: string) => `${from} request failed. Trying ${to}.`,
    modelMigrated: (from: string, to: string) => `${from} is unavailable. Switched to ${to}.`,
    parallelWarning: (count: number) =>
      `${count} other conversations in this project are running or awaiting permission. This conversation will start; switching conversations does not interrupt background work.`,
    referencedFilesPrefix: 'Referenced files:',
    agentReference: (name: string) => `/agent:${name}`
  },
  {
    interruptedByRestart: '上次运行因应用重启而中断。',
    interrupted: '运行已中断。',
    runFailed: '运行失败。',
    remoteOmpDownloadHttpFailed: (status?: number, attempts?: number) =>
      `远程运行时下载失败${status ? `（HTTP ${status}）` : ''}${attempts ? `，已尝试 ${attempts} 次` : ''}。请按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。`,
    remoteOmpDownloadStalled: (stallMs?: number, attempts?: number) =>
      `远程运行时下载停滞${stallMs ? `，连续 ${stallMs} 毫秒` : ''}未收到数据${attempts ? `，已尝试 ${attempts} 次` : ''}。请按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。`,
    remoteOmpDownloadNetworkFailed: (attempts?: number) =>
      `远程运行时下载因网络连接中断而未完成${attempts ? `，已尝试 ${attempts} 次` : ''}。请按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。`,
    remoteOmpDownloadInvalidResponse: (attempts?: number) =>
      `远程运行时下载收到无效响应${attempts ? `，已尝试 ${attempts} 次` : ''}。请按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。`,
    remoteOmpDownloadFailed:
      '远程运行时下载未完成。请检查网络，或按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。',
    remoteOmpHashMismatch:
      '下载的远程运行时校验和与锁定的发布清单不一致。请按 docs/runtime/remote-omp-preseed.md 预置锁定版本的运行时，然后重试。',
    remoteKernelUploadFailed:
      '远程运行组件上传已中断。Phi 已保留确认写入的字节；请重试这条提示以继续上传。',
    noticeTitle: {
      run_interrupted: '运行已中断',
      remote_run_stopped: '已停止上一次远端运行',
      tool_policy_denied: '操作被安全策略拦截',
      runtime_failure: '运行时错误',
      mcp_servers_skipped: '部分连接器未启用',
      remote_skill_sync_failed: '部分远端 Skill 未同步',
      context_maintenance: '上下文整理提示',
      continuation_paused: '自动续跑已暂停',
      model_fallback: '正在切换备用模型',
      model_migrated: '模型已切换',
      warning: '提示',
      error: '错误'
    } as Record<string, string>,
    titleDetailSeparator: '：',
    noticeLevel: { info: '信息', warning: '警告', error: '错误' },
    remoteRunStopped: '已停止上一次未结束的远端运行。',
    mcpLocalSkipped: (names: string) =>
      `本机连接器 ${names} 在远程项目中不可用（它们只能在本机运行）。`,
    mcpOthersSkipped: (list: string) => `以下连接器本次会话未启用：${list}。`,
    mcpReason: {
      unavailable: '未找到',
      stdio_not_allowed: '仅限本机',
      env_not_ready: '环境未就绪',
      profile_changed: '配置已变化',
      missing_key: '缺少密钥',
      not_connected: '未连接'
    } as Record<string, string>,
    mcpOther: (name: string, reason: string) => `${name}（${reason}）`,
    mcpMore: (count: number) => `另有 ${count} 个连接器未列出。`,
    remoteSkillsNotUploaded: (names: string) => `未能上传这些 Skill：${names}。`,
    remoteSkillFailuresOmitted: (count: number) => `另有 ${count} 个 Skill 未能上传。`,
    remoteProjectSkillScanFailed: '无法检查服务器项目中的 Skill。',
    listSeparator: '、',
    requestFailed: '请求失败',
    contextCompacted: '上下文已压缩，较早内容已汇总给模型；聊天时间线会继续保留可见历史。',
    compactionFailure: (detail: string) => `上下文压缩失败${detail ? `：${detail}` : ''}`,
    imagesRemoved: (count: string) =>
      `SDK 为继续压缩，从模型上下文移除了 ${count} 张历史图片；聊天记录中的图片仍可查看。`,
    maintenanceNotice: (detail: string) => `SDK 上下文整理提示：${detail}`,
    continuationFailureLimit: (count: number) =>
      `已连续发生 ${count} 次后台任务失败，Phi 已暂停自动续跑，请查看结果后回复继续。`,
    continuationTotalLimit: (limit: number) =>
      `自动续跑已达 ${limit} 次上限，后台任务已完成，请回复继续。`,
    previousModel: '旧模型',
    availableModel: '可用模型',
    modelFallback: (from: string, to: string) => `${from} 请求失败，正在尝试 ${to}。`,
    modelMigrated: (from: string, to: string) => `${from} 当前不可用，已切换到 ${to}。`,
    parallelWarning: (count: number) =>
      `这个项目里还有 ${count} 个会话正在运行或等待权限。当前会话会继续启动，切换会话不会打断后台进程。`,
    referencedFilesPrefix: '引用文件：',
    agentReference: (name: string) => `调用智能体：${name}`
  }
)
