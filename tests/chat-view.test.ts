import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import ChatView, { ThinkingBlock } from '../src/renderer/src/features/chat/ChatView'
import AgentExecutionCard from '../src/renderer/src/components/AgentExecutionCard'
import { ChatProcessingGroup } from '../src/renderer/src/components/chat/ChatProcessingGroup'
import { ProviderModelIcon } from '../src/renderer/src/components/chat/ProviderModelIcon'
import {
  composerSurfaceSx,
  resolveAutoCompactComposerWidth,
  resolveAutoCompactComposerWidth
} from '../src/renderer/src/components/chat/composerControlStyles'
import ToolCallCard from '../src/renderer/src/components/ToolCallCard'
import ToolGroupCard from '../src/renderer/src/components/ToolGroupCard'
import {
  canNavigatePromptHistory,
  nextPromptHistoryCursor,
  promptHistoryFromMessages
} from '../src/renderer/src/lib/promptHistory'
import {
  appendInputReference,
  composeInputWithFileReferences,
  filterInputFileReferenceCandidates,
  findActiveInputFileReference,
  findActiveInputInvocationReference,
  formatInputFileReferences,
  formatInputFileReferenceTarget,
  formatPromptAgentReference,
  formatSkillPromptReference,
  parseInputInvocationReferences,
  inputFileReferencePathsFromDroppedFiles,
  inputFileReferenceDirectoryPath,
  inputFileReferenceLeafQuery,
  parseInputFileReferences,
  removeInputInvocationReferenceRange,
  replaceInputReferenceRange
} from '../src/renderer/src/lib/inputReferences'
import { toolActionKind } from '../src/renderer/src/lib/toolActions'
import type { ChatResourceMention } from '../src/renderer/src/lib/chatResourceMentions'
import type { SessionPermissionMode, WorkMode } from '../src/shared/sessionMode'
import {
  stripSuggestedNextActionFromText,
  suggestedNextActionPlaceholderFromMessages,
  suggestedNextActionToAccept
} from '../src/renderer/src/lib/suggestedNextAction'
import type {
  AgentUserInteractionRequest,
  AgentExecutionItem,
  ChatItem,
  ModelOption,
  PromptAgentSummary,
  SkillSummary,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolCallItem
} from '../src/renderer/src/types'

function renderChat(
  messages: ChatItem[],
  options: {
    recoveryNotice?: ReactNode
    legacyRemoteSession?: boolean
    permissionMode?: SessionPermissionMode
    workMode?: WorkMode
    pendingApproval?: ToolApprovalRequest | null
    isGenerating?: boolean
    currentRunStartedAt?: string
    disableModelControls?: boolean
    thinkingLevel?: ThinkingLevel
    selectedModel?: ModelOption
    compactComposerControls?: boolean
    input?: string
    images?: Array<{ mimeType: 'image/png'; data: string }>
    canQueue?: boolean
    pendingUserInteraction?: AgentUserInteractionRequest | null
    queuedPrompts?: Array<{ id: string; text: string }>
    skills?: SkillSummary[]
    resourceMentions?: readonly ChatResourceMention[]
    promptAgents?: PromptAgentSummary[]
    onOpenLocalPath?: (path: string, kind: 'file' | 'directory') => void
    onOpenWebUrl?: (url: string) => void
    onForkUserMessage?: (messageId: string) => void
    disablePermissionModeSelect?: boolean
    disableWorkModeSelect?: boolean
    contextUsageTarget?: {
      sessionPath: string | null
      phiSessionId: string | null
      sessionGeneration: number
    }
    contextCompacting?: boolean
  } = {}
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ChatView, {
        messages,
        recoveryNotice: options.recoveryNotice,
        legacyRemoteSession: options.legacyRemoteSession,
        onCreateSessionInProject: () => undefined,
        input: options.input ?? '',
        images: options.images,
        messagesContainerRef: () => undefined,
        canSend: true,
        canQueue: options.canQueue ?? false,
        isGenerating: options.isGenerating ?? false,
        currentRunStartedAt: options.currentRunStartedAt,
        models: [
          {
            providerId: 'kimi-code',
            modelId: 'kimi-for-coding',
            name: 'Kimi Coding',
            thinkingLevels: ['low', 'medium', 'high']
          }
        ],
        selectedModel: options.selectedModel ?? {
          providerId: 'kimi-code',
          modelId: 'kimi-for-coding',
          name: 'Kimi Coding',
          thinkingLevels: ['low', 'medium', 'high']
        },
        contextUsageTarget: options.contextUsageTarget,
        contextCompacting: options.contextCompacting,
        skills: options.skills ?? [],
        resourceMentions: options.resourceMentions,
        promptAgents: options.promptAgents ?? [],
        onSelectModel: () => undefined,
        thinkingLevel: options.thinkingLevel ?? 'high',
        onSelectThinkingLevel: () => undefined,
        onInputChange: () => undefined,
        onChatSubmit: async (event) => event.preventDefault(),
        onStopGeneration: async () => undefined,
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined,
        onOpenLocalPath: options.onOpenLocalPath,
        onOpenWebUrl: options.onOpenWebUrl,
        onForkUserMessage: options.onForkUserMessage,
        permissionMode: options.permissionMode ?? 'auto',
        onSelectPermissionMode: () => undefined,
        disablePermissionModeSelect: options.disablePermissionModeSelect,
        workMode: options.workMode ?? 'auto',
        onSelectWorkMode: () => undefined,
        disableWorkModeSelect: options.disableWorkModeSelect,
        disableModelControls: options.disableModelControls ?? false,
        pendingApproval: options.pendingApproval ?? null,
        pendingUserInteraction: options.pendingUserInteraction ?? null,
        queuedPrompts: options.queuedPrompts ?? [],
        onRespondApproval: () => undefined,
        onRespondUserInteraction: () => undefined,
        onSendQueuedPrompt: () => undefined,
        onEditQueuedPrompt: () => '',
        onRemoveQueuedPrompt: () => undefined,
        compactComposerControls: options.compactComposerControls ?? false
      })
    )
  )
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('legacy remote history replaces the prompt bar with a bilingual new-session action', () => {
  const chinese = renderChat([{ id: 'history', role: 'user', content: '旧消息' }], {
    legacyRemoteSession: true
  })
  assert.match(chinese, /data-phi-legacy-remote-session="true"/)
  assert.match(chinese, /此会话由旧版远程运行时创建，无法继续。/)
  assert.match(chinese, /新建会话/)
  assert.match(chinese, /旧消息/)
  assert.doesNotMatch(chinese, /data-phi-file-drop-target="chat-composer"/)

  setUiLanguage('en')
  const english = renderChat([], { legacyRemoteSession: true })
  assert.match(
    english,
    /This session was created by the legacy remote runtime and cannot continue\./
  )
  assert.match(english, /New session/)
  setUiLanguage('zh-CN')
})

test('reconnect notice is a temporary overlay in the message pane, outside transcript items', () => {
  const markup = renderChat([{ id: 'history-1', role: 'user', content: '已有历史消息' }], {
    recoveryNotice: createElement('span', null, '正在连接远程会话…')
  })

  assert.match(markup, /data-phi-recovery-notice="true"/)
  assert.equal((markup.match(/正在连接远程会话/g) ?? []).length, 1)
  assert.ok(markup.indexOf('已有历史消息') < markup.indexOf('data-phi-recovery-notice'))
  assert.ok(
    markup.indexOf('data-phi-recovery-notice') <
      markup.indexOf('data-phi-file-drop-target="chat-composer"')
  )
  assert.doesNotMatch(renderChat([]), /data-phi-recovery-notice/)
})

test('chat history receives the workspace resource catalog for user and assistant messages', () => {
  const resources: ChatResourceMention[] = [
    { kind: 'skill', id: '/skills/grill-me/SKILL.md', name: 'grill-me' },
    { kind: 'wrapper', id: 'nf-core/modules/salmon', name: 'Salmon' },
    { kind: 'plugin', id: 'office', name: 'Office' },
    { kind: 'mcp', id: 'serena', name: 'Serena' }
  ]
  const markup = renderChat(
    [
      { id: 'user-resource', role: 'user', content: '$grill-me\n怎么开发一个 ios app' },
      {
        id: 'assistant-resource',
        role: 'assistant',
        content: '使用 $grill-me 技能，配合 wrapper:Salmon、plugin:Office 和 connector:Serena。'
      }
    ],
    { resourceMentions: resources }
  )
  assert.equal((markup.match(/data-phi-resource-mention="skill"/g) ?? []).length, 2)
  for (const kind of ['wrapper', 'plugin', 'mcp']) {
    assert.match(markup, new RegExp(`data-phi-resource-mention="${kind}"`))
  }
  const bareMarkup = renderChat(
    [
      {
        id: 'assistant-bare',
        role: 'assistant',
        content: '使用 grill-me 技能，配合 Salmon、Office 和 Serena。'
      }
    ],
    { resourceMentions: resources }
  )
  assert.doesNotMatch(bareMarkup, /data-phi-resource-mention=/)
})

test('chat view threads the in-app web opener to assistant markdown links', () => {
  const markup = renderChat(
    [
      {
        id: 'assistant-web-link',
        role: 'assistant',
        content: '[Open the docs](https://example.com/docs)'
      }
    ],
    { onOpenWebUrl: () => undefined }
  )

  assert.match(markup, /href="https:\/\/example\.com\/docs"/)
  assert.match(markup, /data-phi-open-web-url="in-app"/)
})

function renderChatError(content: string): string {
  return renderChat([{ id: 'error-1', role: 'error', content }])
}

function renderToolGroup(
  items: ToolCallItem[],
  options: { onJumpToNotebookCell?: () => void } = {}
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ToolGroupCard, {
        items,
        onJumpToNotebookCell: options.onJumpToNotebookCell
      })
    )
  )
}

function renderToolCall(
  item: ToolCallItem,
  options: { onJumpToNotebookCell?: () => void } = {}
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ToolCallCard, {
        item,
        onJumpToNotebookCell: options.onJumpToNotebookCell
      })
    )
  )
}

test('collapsed hosted fetch card names its PubMed query', () => {
  const markup = renderToolCall({
    id: 'fetch-1',
    role: 'tool',
    toolName: 'web_fetch',
    argsPreview: 'https://pubmed.ncbi.nlm.nih.gov/?term=MID1IP1+OR+Mig12',
    argsJson: JSON.stringify({ url: 'https://pubmed.ncbi.nlm.nih.gov/?term=MID1IP1+OR+Mig12' }),
    output: 'results',
    status: 'done'
  })
  assert.match(markup, /PubMed 检索：MID1IP1 OR Mig12/)
})

function renderThinkingBlock(content: string, durationMs?: number, isRunning = false): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ThinkingBlock, {
        content,
        durationMs,
        isRunning
      })
    )
  )
}

function withMockedNow<T>(isoTimestamp: string, run: () => T): T {
  const originalNow = Date.now
  Date.now = () => Date.parse(isoTimestamp)
  try {
    return run()
  } finally {
    Date.now = originalNow
  }
}

test('chat view builds input history from submitted user messages', () => {
  const history = promptHistoryFromMessages([
    { id: 'user-1', role: 'user', content: '第一条' },
    { id: 'assistant-1', role: 'assistant', content: '收到' },
    { id: 'user-2', role: 'user', content: '  第二条  ' },
    { id: 'user-empty', role: 'user', content: '   ' }
  ])

  assert.deepEqual(history, ['第一条', '第二条'])
})

test('chat view navigates input history like a command line', () => {
  const historyLength = 3

  assert.equal(nextPromptHistoryCursor(historyLength, null, 'previous'), 2)
  assert.equal(nextPromptHistoryCursor(historyLength, 2, 'previous'), 1)
  assert.equal(nextPromptHistoryCursor(historyLength, 0, 'previous'), 0)
  assert.equal(nextPromptHistoryCursor(historyLength, 0, 'next'), 1)
  assert.equal(nextPromptHistoryCursor(historyLength, 2, 'next'), null)
  assert.equal(nextPromptHistoryCursor(historyLength, null, 'next'), null)
  assert.equal(canNavigatePromptHistory('', null, 'previous'), true)
  assert.equal(canNavigatePromptHistory('   ', null, 'previous'), true)
  assert.equal(canNavigatePromptHistory('typed draft', null, 'previous'), false)
  assert.equal(canNavigatePromptHistory('typed draft', null, 'next'), false)
  assert.equal(canNavigatePromptHistory('历史内容', 1, 'previous'), true)
  assert.equal(canNavigatePromptHistory('历史内容', 1, 'next'), true)
})

test('chat view formats add-menu references for prompt input', () => {
  assert.equal(
    formatInputFileReferences(['/workspace/a.csv', '/workspace/b.pdf']),
    '引用文件：\n- `/workspace/a.csv`\n- `/workspace/b.pdf`'
  )
  assert.equal(
    formatInputFileReferences(
      ['/workspace/a.csv', '/workspace/.env', '/workspace/src/.cache/config.json'],
      '/workspace'
    ),
    '引用文件：`/workspace/a.csv`'
  )
  const droppedFile = { path: '/workspace/dropped.csv' } as File & { path: string }
  const bridgedFile = { path: '/workspace/legacy.csv' } as File & { path: string }
  assert.deepEqual(inputFileReferencePathsFromDroppedFiles([droppedFile]), [
    '/workspace/dropped.csv'
  ])
  assert.deepEqual(
    inputFileReferencePathsFromDroppedFiles([bridgedFile, bridgedFile], () => {
      throw new Error('webUtils unavailable')
    }),
    ['/workspace/legacy.csv']
  )
  assert.deepEqual(
    inputFileReferencePathsFromDroppedFiles([bridgedFile], () => '/workspace/ui.csv'),
    ['/workspace/ui.csv']
  )
  assert.equal(formatSkillPromptReference({ name: 'omics-visualization' }), '$omics-visualization')
  assert.equal(
    formatPromptAgentReference({ name: 'executor', trigger: '/prompts:executor' }),
    '/prompts:executor'
  )
  assert.equal(
    formatPromptAgentReference({
      name: 'Visualization',
      source: 'phi-agent',
      trigger: '调用智能体：Visualization'
    }),
    '调用智能体：Visualization'
  )
  assert.equal(
    appendInputReference('先分析数据', '$omics-visualization'),
    '先分析数据\n$omics-visualization'
  )
  assert.deepEqual(
    parseInputInvocationReferences(
      '$omics-visualization\n/prompts:analyst\n调用智能体：Visualization\n正文',
      [{ name: 'omics-visualization' }],
      [
        { name: 'analyst', source: 'codex-prompt', trigger: '/prompts:analyst' },
        {
          name: 'Visualization',
          source: 'phi-agent',
          trigger: '调用智能体：Visualization'
        }
      ]
    ),
    {
      references: [
        { kind: 'skill', name: 'omics-visualization', text: '$omics-visualization' },
        { kind: 'agent', name: 'analyst', text: '/prompts:analyst' },
        { kind: 'agent', name: 'Visualization', text: '调用智能体：Visualization' }
      ],
      body: '正文'
    }
  )
  assert.deepEqual(
    parseInputInvocationReferences(
      '/agent:Visualization\n正文',
      [],
      [
        {
          name: 'Visualization',
          source: 'phi-agent',
          trigger: '调用智能体：Visualization'
        }
      ]
    ),
    {
      references: [{ kind: 'agent', name: 'Visualization', text: '/agent:Visualization' }],
      body: '正文'
    }
  )
})

test('chat view resolves skill and agent shortcut queries in prompt input', () => {
  assert.deepEqual(findActiveInputInvocationReference('$ann', 4), {
    kind: 'skill',
    start: 0,
    end: 4,
    query: 'ann',
    operator: '$'
  })
  assert.deepEqual(findActiveInputInvocationReference('用 $ann 读取', 6), {
    kind: 'skill',
    start: 2,
    end: 6,
    query: 'ann',
    operator: '$'
  })
  assert.deepEqual(findActiveInputInvocationReference('/prompts:ana', 12), {
    kind: 'agent',
    start: 0,
    end: 12,
    query: 'ana',
    operator: '/prompts:'
  })
  assert.deepEqual(findActiveInputInvocationReference('/agent:Vis', 10), {
    kind: 'agent',
    start: 0,
    end: 10,
    query: 'Vis',
    operator: '/agent:'
  })
  assert.deepEqual(findActiveInputInvocationReference('/', 1), {
    kind: 'agent',
    start: 0,
    end: 1,
    query: '',
    operator: '/'
  })
  assert.deepEqual(findActiveInputInvocationReference('请用 /Vis 画图', 7), {
    kind: 'agent',
    start: 3,
    end: 7,
    query: 'Vis',
    operator: '/'
  })
  assert.equal(findActiveInputInvocationReference('src/App.tsx', 11), null)
  assert.equal(findActiveInputInvocationReference('/Users/demo/file', 16), null)
  assert.equal(findActiveInputInvocationReference('https://example.com/a', 21), null)
  assert.equal(findActiveInputInvocationReference('/ data', 6), null)
  assert.equal(findActiveInputInvocationReference('price$ann', 9), null)
  assert.equal(findActiveInputInvocationReference('$ann data', 9), null)

  const replacement = removeInputInvocationReferenceRange('使用 $ann 整理数据', {
    kind: 'skill',
    start: 3,
    end: 7,
    query: 'ann',
    operator: '$'
  })
  assert.equal(replacement.value, '使用 整理数据')
  assert.equal(replacement.cursor, 3)
})

test('chat view resolves @ file reference queries in prompt input', () => {
  assert.deepEqual(findActiveInputFileReference('请看 @src/App', 11), {
    start: 3,
    end: 11,
    query: 'src/App'
  })
  assert.deepEqual(findActiveInputFileReference('请看@src/App', 10), {
    start: 2,
    end: 10,
    query: 'src/App'
  })
  assert.deepEqual(findActiveInputFileReference('请看@', 3), {
    start: 2,
    end: 3,
    query: ''
  })
  assert.deepEqual(findActiveInputFileReference('请检查@并总结', 4), {
    start: 3,
    end: 4,
    query: ''
  })
  assert.deepEqual(findActiveInputFileReference('请检查@src/App并总结', 11), {
    start: 3,
    end: 11,
    query: 'src/App'
  })
  assert.equal(
    inputFileReferenceDirectoryPath('/workspace/project', 'src/renderer/App'),
    '/workspace/project/src/renderer'
  )
  assert.equal(inputFileReferenceDirectoryPath('/workspace/project', ''), '/workspace/project')
  assert.equal(inputFileReferenceLeafQuery('src/renderer/App'), 'App')
  assert.equal(inputFileReferenceDirectoryPath('/workspace/project', '../secret'), null)
  assert.equal(inputFileReferenceDirectoryPath('/workspace/project', '.git/config'), null)
  assert.equal(inputFileReferenceDirectoryPath('/workspace/project', 'src/.cache/file'), null)

  assert.equal(
    formatInputFileReferenceTarget({
      path: '/workspace/project/src/App.tsx',
      name: 'App.tsx',
      displayPath: 'src/App.tsx',
      kind: 'file'
    }),
    '引用文件：`./src/App.tsx`'
  )
  assert.equal(
    formatInputFileReferenceTarget({
      path: '/workspace/project/src',
      name: 'src',
      displayPath: 'src',
      kind: 'directory'
    }),
    '引用文件：`./src/`'
  )

  const replacement = replaceInputReferenceRange(
    '请检查 @src/App',
    { start: 4, end: 12, query: 'src/App' },
    '引用文件：`./src/App.tsx`'
  )
  assert.equal(replacement.value, '引用文件：`./src/App.tsx`\n请检查 ')
  assert.equal(replacement.cursor, '请检查 '.length)

  const inlineReplacement = replaceInputReferenceRange(
    '请检查@src/App并总结',
    { start: 3, end: 11, query: 'src/App' },
    '引用文件：`./src/App.tsx`'
  )
  assert.equal(inlineReplacement.value, '引用文件：`./src/App.tsx`\n请检查并总结')
  assert.equal(inlineReplacement.cursor, '请检查'.length)

  const bareTriggerReplacement = replaceInputReferenceRange(
    '请检查@并总结',
    { start: 3, end: 4, query: '' },
    '引用文件：`./src/App.tsx`'
  )
  assert.equal(bareTriggerReplacement.value, '引用文件：`./src/App.tsx`\n请检查并总结')
  assert.equal(bareTriggerReplacement.cursor, '请检查'.length)

  assert.deepEqual(
    filterInputFileReferenceCandidates(
      [
        {
          path: '/workspace/project/src',
          name: 'src',
          displayPath: 'src',
          kind: 'directory'
        },
        {
          path: '/workspace/project/package.json',
          name: 'package.json',
          displayPath: 'package.json',
          kind: 'file'
        },
        {
          path: '/workspace/project/.env',
          name: '.env',
          displayPath: '.env',
          kind: 'file'
        },
        {
          path: '/workspace/project/.git',
          name: '.git',
          displayPath: '.git',
          kind: 'directory'
        },
        {
          path: '/workspace/project/src/.cache/config.json',
          name: 'config.json',
          displayPath: 'src/.cache/config.json',
          kind: 'file'
        }
      ],
      'pack'
    ).map((entry) => entry.displayPath),
    ['package.json']
  )
  assert.deepEqual(
    filterInputFileReferenceCandidates(
      [
        {
          path: '/workspace/project/src',
          name: 'src',
          displayPath: 'src',
          kind: 'directory'
        },
        {
          path: '/workspace/project/.env',
          name: '.env',
          displayPath: '.env',
          kind: 'file'
        },
        {
          path: '/workspace/project/.git',
          name: '.git',
          displayPath: '.git',
          kind: 'directory'
        }
      ],
      ''
    ).map((entry) => entry.displayPath),
    ['src']
  )
})

test('queued messages offer send, edit and remove actions with a composer-draft guard', () => {
  setUiLanguage('zh-CN')
  const queuedPrompts = [{ id: 'queued-1', text: '稍后发送' }]
  const chinese = renderChat([], { queuedPrompts })
  assert.match(chinese, /aria-label="立即发送排队消息"/)
  assert.match(chinese, /aria-label="编辑排队消息"/)
  assert.match(chinese, /aria-label="移除排队消息"/)

  const blocked = renderChat([], { queuedPrompts, input: '不能覆盖的草稿' })
  const editButton = blocked.match(/<button\b[^>]*aria-label="编辑排队消息"[^>]*>/)?.[0]
  assert.ok(editButton)
  assert.match(editButton, /disabled/)
  assert.match(blocked, /title="请先清空输入框，再编辑这条排队消息"/)

  setUiLanguage('en')
  const english = renderChat([], { queuedPrompts })
  assert.match(english, /aria-label="Send queued message now"/)
  assert.match(english, /aria-label="Edit queued message"/)
  assert.match(english, /aria-label="Remove queued message"/)
  setUiLanguage('zh-CN')
})

test('chat composer input references preserve editable body spaces', () => {
  assert.deepEqual(parseInputFileReferences('hello '), {
    references: [],
    body: 'hello '
  })
  assert.deepEqual(parseInputFileReferences('hello\n'), {
    references: [],
    body: 'hello\n'
  })
  assert.equal(composeInputWithFileReferences([], 'hello '), 'hello ')
  assert.equal(composeInputWithFileReferences([], 'hello\n'), 'hello\n')
  assert.equal(composeInputWithFileReferences([], '  '), '  ')
  assert.deepEqual(parseInputFileReferences('引用文件：`/workspace/a.csv`\nhello '), {
    references: ['/workspace/a.csv'],
    body: 'hello '
  })
  assert.deepEqual(parseInputFileReferences('引用文件：`/workspace/a.csv`\nhello\n'), {
    references: ['/workspace/a.csv'],
    body: 'hello\n'
  })
  assert.equal(
    composeInputWithFileReferences(['/workspace/a.csv'], 'hello '),
    '引用文件：`/workspace/a.csv`\nhello '
  )
})

test('chat view parses and renders file references as cards', () => {
  assert.deepEqual(
    parseInputFileReferences(
      '引用文件：\n- `/workspace/hibit.diff.exp.genes.csv`\n- `/workspace/sirna.diff.exp.genes.csv`\n帮我绘制交叠情况'
    ),
    {
      references: ['/workspace/hibit.diff.exp.genes.csv', '/workspace/sirna.diff.exp.genes.csv'],
      body: '帮我绘制交叠情况'
    }
  )

  const composerMarkup = renderChat([], {
    input: '引用文件：`/workspace/hibit.diff.exp.genes.csv`\n随心输入'
  })
  assert.match(composerMarkup, /data-phi-file-drop-target="chat-composer"/)
  assert.match(composerMarkup, /hibit\.diff\.exp\.genes\.csv/)
  assert.match(composerMarkup, /aria-label="移除引用文件 hibit\.diff\.exp\.genes\.csv"/)
  assert.match(composerMarkup, /data-phi-composer-editor="codemirror"/)
  assert.doesNotMatch(composerMarkup, /引用文件：/)

  const officeComposerMarkup = renderChat([], {
    input: '引用文件：`/workspace/商铺.pptx`\n检查演示文稿'
  })
  assert.equal(officeComposerMarkup.match(/data-phi-material-icon="powerpoint"/g)?.length ?? 0, 1)
  assert.doesNotMatch(officeComposerMarkup, /data-phi-missing-material-icon="powerpoint"/)

  const messageMarkup = renderChat([
    {
      id: 'user-1',
      role: 'user',
      content:
        '引用文件：\n- `/workspace/hibit.diff.exp.genes.csv`\n- `/workspace/sirna.diff.exp.genes.csv`\n帮我绘制一张图对比HiBiT和siRNA两组差异基因之间的交叠情况'
    }
  ])
  assert.match(messageMarkup, /hibit\.diff\.exp\.genes\.csv/)
  assert.match(messageMarkup, /sirna\.diff\.exp\.genes\.csv/)
  assert.match(messageMarkup, /帮我绘制一张图/)
  assert.match(messageMarkup, /border-radius:18px/)
  assert.doesNotMatch(messageMarkup, />CSV</)
  assert.doesNotMatch(messageMarkup, /引用文件：/)
})

test('chat composer uses the inline editor for agent and skill references', () => {
  const markup = renderChat([], {
    input: '$anndata\n/prompts:analyst\n调用智能体：Visualization\n整理一下数据',
    skills: [
      {
        id: '/skills/anndata/SKILL.md',
        name: 'anndata',
        description: 'AnnData skill',
        filePath: '/skills/anndata/SKILL.md',
        source: 'bundled',
        scope: 'user',
        sourceCategory: 'bundled',
        sourceCategoryLabel: 'System',
        enabled: true,
        globalEnabled: true,
        globalOverride: null,
        projectOverride: null,
        core: false,
        disabled: false
      }
    ],
    promptAgents: [
      {
        id: '/prompts/analyst.md',
        name: 'analyst',
        description: 'Analyst prompt',
        source: 'codex-prompt',
        trigger: '/prompts:analyst'
      },
      {
        id: '/agents/Visualization.md',
        name: 'Visualization',
        description: 'Visualization agent',
        source: 'phi-agent',
        trigger: '调用智能体：Visualization'
      }
    ]
  })

  assert.match(markup, /data-phi-composer-editor="codemirror"/)
  assert.doesNotMatch(markup, /data-phi-slot="composer-reference-chips"/)
  assert.doesNotMatch(markup, /<textarea/)
})

test('chat composer offers skill and agent shortcut reference candidates', () => {
  const skillMarkup = renderChat([], {
    input: '$ann',
    skills: [
      {
        id: '/skills/anndata/SKILL.md',
        name: 'anndata',
        description: 'AnnData skill',
        filePath: '/skills/anndata/SKILL.md',
        source: 'bundled',
        scope: 'user',
        sourceCategory: 'bundled',
        sourceCategoryLabel: 'System',
        enabled: true,
        globalEnabled: true,
        globalOverride: null,
        projectOverride: null,
        core: false,
        disabled: false
      },
      {
        id: '/skills/scanpy/SKILL.md',
        name: 'scanpy',
        description: 'Scanpy skill',
        filePath: '/skills/scanpy/SKILL.md',
        source: 'bundled',
        scope: 'user',
        sourceCategory: 'bundled',
        sourceCategoryLabel: 'System',
        enabled: true,
        globalEnabled: true,
        globalOverride: null,
        projectOverride: null,
        core: false,
        disabled: false
      }
    ]
  })
  assert.match(skillMarkup, /aria-label="引用 Skill 或智能体"/)
  assert.match(skillMarkup, />\$ann</)
  assert.match(skillMarkup, />anndata</)
  assert.doesNotMatch(skillMarkup, />scanpy</)

  const agentMarkup = renderChat([], {
    input: '/agent:Vis',
    promptAgents: [
      {
        id: '/agents/Visualization.md',
        name: 'Visualization',
        description: 'Visualization agent',
        source: 'phi-agent',
        trigger: '调用智能体：Visualization'
      },
      {
        id: '/prompts/analyst.md',
        name: 'analyst',
        description: 'Analyst prompt',
        source: 'codex-prompt',
        trigger: '/prompts:analyst'
      }
    ]
  })
  assert.match(agentMarkup, /aria-label="引用 Skill 或智能体"/)
  assert.match(agentMarkup, />\/agent:Vis</)
  assert.match(agentMarkup, />Visualization</)
  assert.doesNotMatch(agentMarkup, />analyst</)
})

test('chat composer routes the unified catalog to the inline editor', () => {
  const catalog: ChatResourceMention[] = [
    {
      kind: 'wrapper',
      id: 'nf-core/rnaseq',
      name: 'RNA-seq',
      icon: { key: 'wrapper-chip' },
      onOpen: () => undefined
    },
    {
      kind: 'mcp',
      id: 'pubmed',
      name: 'PubMed',
      icon: { key: 'connector-chip' },
      onOpen: () => undefined
    },
    {
      kind: 'plugin',
      id: 'office',
      name: 'Office',
      icon: { key: 'plugin-chip' },
      onOpen: () => undefined
    }
  ]
  const markup = renderChat([], {
    input:
      'wrapper://nf-core%2Frnaseq\nmcp://pubmed\nplugin://office\n/prompts:Reviewer\nhttps://example.com/paper\n整理资料',
    resourceMentions: catalog,
    promptAgents: [
      {
        id: '/agents/reviewer.md',
        name: 'Reviewer',
        description: 'Reviews drafts',
        source: 'user',
        trigger: '/prompts:Reviewer',
        icon: { key: 'agent-chip' }
      }
    ],
    onOpenWebUrl: () => undefined
  })
  assert.match(markup, /data-phi-composer-editor="codemirror"/)
  assert.doesNotMatch(markup, /data-phi-slot="composer-reference-chips"/)
  assert.doesNotMatch(markup, /<textarea/)
})

test('chat view keeps user messages right aligned inside virtual rows', () => {
  const markup = renderChat([{ id: 'user-1', role: 'user', content: '当前运行的notebook有哪些' }])

  assert.match(
    markup,
    /\{[^}]*display:flex;[^}]*flex-direction:column;padding-top:0px;min-width:0;\}/
  )
  assert.match(markup, /align-self:flex-end;max-width:75%/)
  assert.match(markup, /当前运行的notebook有哪些/)
})

test('chat view shows copy and edit hover actions for normal user messages', () => {
  const markup = renderChat([{ id: 'user-1', role: 'user', content: '当前运行的notebook有哪些' }])

  assert.match(markup, /aria-label="复制消息"/)
  assert.match(markup, /aria-label="编辑消息"/)
  assert.doesNotMatch(markup, /aria-label="重试消息"/)
})

test('chat view keeps fork actions off user messages', () => {
  const markup = renderChat(
    [
      {
        id: 'image-event',
        role: 'user',
        content: '',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
      }
    ],
    { onForkUserMessage: () => undefined }
  )
  assert.doesNotMatch(markup, /aria-label="从此消息分叉会话"/)
})

test('chat view shows copy and fork actions for agent replies', () => {
  const markup = renderChat(
    [
      { id: 'user-1', role: 'user', content: 'question' },
      { id: 'assistant-1', role: 'assistant', content: 'answer' }
    ],
    { onForkUserMessage: () => undefined }
  )

  assert.match(markup, /aria-label="复制消息"/)
  assert.match(markup, /aria-label="从此消息分叉会话"/)
})

test('chat view previews a pasted image and permits an image-only message', () => {
  const image = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' }
  const markup = renderChat([{ id: 'user-image', role: 'user', content: '', images: [image] }], {
    images: [image]
  })
  assert.match(markup, /aria-label="待发送图片"/)
  assert.match(markup, /aria-label="预览待发送图片 1"/)
  assert.match(markup, /aria-label="移除图片 1"/)
  assert.match(markup, /aria-label="预览消息图片 1"/)
  assert.match(markup, /alt="消息图片 1"/)
  assert.doesNotMatch(markup, /aria-label="编辑消息"/)
})

test('chat view shows each changed file with counts and an open action', () => {
  const markup = renderChat(
    [
      { id: 'user-1', role: 'user', content: 'edit the result' },
      {
        id: 'changes-1',
        role: 'workspace_changes',
        files: [
          {
            path: '/project/result.txt',
            displayPath: 'result.txt',
            status: 'modified',
            added: 2,
            deleted: 1,
            diff: {
              sessionId: '11111111-1111-1111-1111-111111111111',
              id: 'a'.repeat(64),
              bytes: 32
            }
          }
        ],
        totalChanged: 1,
        truncated: false
      }
    ],
    { onOpenLocalPath: () => undefined }
  )
  assert.match(markup, /运行期间文件变化/)
  assert.match(markup, /aria-label="预览改动文件 result\.txt"/)
  assert.match(markup, /aria-label="查看 result\.txt 的本轮差异"/)
  assert.match(markup, />\+2<\/span>/)
  assert.match(markup, />−1<\/span>/)
})

test('workspace changes show four files before expanding the rest', () => {
  const markup = renderChat([
    {
      id: 'changes-compact',
      role: 'workspace_changes',
      files: Array.from({ length: 6 }, (_, index) => ({
        path: `/project/result-${index}.txt`,
        displayPath: `result-${index}.txt`,
        status: 'added' as const,
        added: index + 1,
        deleted: 0
      })),
      totalChanged: 6,
      truncated: false
    }
  ])

  assert.equal((markup.match(/data-phi-workspace-change-row=/g) ?? []).length, 4)
  assert.match(markup, /显示其余 2 项/)
  assert.doesNotMatch(markup, /result-5\.txt/)
})

test('a truncated change list stays visibly marked while collapsed', () => {
  const markup = renderChat([
    {
      id: 'changes-truncated',
      role: 'workspace_changes',
      files: [
        {
          path: '/project/report.txt',
          displayPath: 'report.txt',
          status: 'added',
          added: 1,
          deleted: 0
        }
      ],
      totalChanged: 50,
      truncated: true
    }
  ])

  assert.match(markup, /列表截断/)
})

test('chat view shows delivered files with a preview action and current-file notice', () => {
  const markup = renderChat(
    [
      {
        id: 'delivery-1',
        role: 'presented_files',
        files: [
          {
            path: '/project/report.pdf',
            displayPath: 'report.pdf',
            bytes: 123,
            description: '报告'
          }
        ]
      }
    ],
    { onOpenLocalPath: () => undefined }
  )
  assert.match(markup, /aria-label="交付文件"/)
  assert.match(markup, /aria-label="预览交付文件 report.pdf"/)
  assert.match(markup, /data-phi-presented-file-row="true"/)
  assert.match(markup, /<button[^>]*aria-label="预览交付文件 report\.pdf"/)
  assert.match(markup, /报告/)
  assert.match(markup, /内容可能已更改/)
})

test('chat view renders ui blocks and the invalid replay fallback', () => {
  const markup = renderChat([
    {
      id: 'ui-blocks-valid',
      role: 'ui_blocks',
      blocks: [{ type: 'metrics', title: '质控摘要', items: [{ label: '样本数', value: 12 }] }]
    },
    { id: 'ui-blocks-invalid', role: 'ui_blocks', blocks: null }
  ])

  assert.match(markup, /aria-label="结构化结果"/u)
  assert.match(markup, /质控摘要/u)
  assert.match(markup, /样本数/u)
  assert.match(markup, /无法显示结构化内容/u)
})

test('chat view groups separate PNG and PDF deliveries under one title and notice', () => {
  const markup = renderChat(
    [
      {
        id: 'delivery-png',
        role: 'presented_files',
        runId: 'run-1',
        files: [{ path: '/project/heatmap.png', displayPath: 'heatmap.png', bytes: 302_000 }]
      },
      {
        id: 'delivery-pdf',
        role: 'presented_files',
        runId: 'run-1',
        files: [{ path: '/project/heatmap.pdf', displayPath: 'heatmap.pdf', bytes: 8_800 }]
      }
    ],
    { onOpenLocalPath: () => undefined }
  )

  assert.equal((markup.match(/aria-label="交付文件"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-presented-file-row="true"/g) ?? []).length, 2)
  assert.equal((markup.match(/>打开的是工作区中的当前文件，内容可能已更改。</g) ?? []).length, 1)
  assert.match(markup, />2 个</)
  assert.match(markup, /aria-label="预览交付文件 heatmap\.png"/)
  assert.match(markup, /aria-label="预览交付文件 heatmap\.pdf"/)
  assert.doesNotMatch(markup, /data-phi-slot="local-markdown-image"/)
})

test('chat view deduplicates repeated deliverables across continuation runs in one turn', () => {
  const markup = renderChat(
    [
      { id: 'user-1', role: 'user', content: 'analyze cohort' },
      {
        id: 'delivery-run-1',
        role: 'presented_files',
        runId: 'run-1',
        files: [
          {
            path: '/project/answer.txt',
            displayPath: 'answer.txt',
            bytes: 1009,
            description: 'Initial summary'
          },
          {
            path: '/project/script.py',
            displayPath: 'script.py',
            bytes: 9000,
            description: 'Analysis script'
          }
        ]
      },
      {
        id: 'delivery-run-2',
        role: 'presented_files',
        runId: 'run-2',
        files: [
          {
            path: '/project/answer.txt',
            displayPath: 'answer.txt',
            bytes: 1009,
            description: 'Verified summary'
          }
        ]
      }
    ],
    { onOpenLocalPath: () => undefined }
  )

  assert.equal((markup.match(/aria-label="交付文件"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-presented-file-row="true"/g) ?? []).length, 2)
  assert.match(markup, />2 个</)
  assert.match(markup, /Verified summary/)
  assert.doesNotMatch(markup, /Initial summary/)
})

test('chat view shows delivered files after a later tool call and closing reply', () => {
  const markup = renderChat(
    [
      { id: 'user-1', role: 'user', content: 'make a figure' },
      { id: 'summary-1', role: 'assistant', content: 'Two comparisons are complete.' },
      {
        id: 'delivery-1',
        role: 'presented_files',
        files: [{ path: '/project/figure.png', displayPath: 'figure.png', bytes: 123 }]
      },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'present_files',
        argsPreview: '',
        argsJson: '',
        output: 'done',
        status: 'done'
      },
      { id: 'assistant-final', role: 'assistant', content: 'Figure is ready.' }
    ],
    { onOpenLocalPath: () => undefined }
  )

  assert.match(markup, /Figure is ready/)
  assert.match(markup, /aria-label="预览交付文件 figure\.png"/)
  assert.ok(markup.indexOf('Figure is ready') < markup.indexOf('预览交付文件 figure.png'))
})

test('chat composer offers the selected permission and task modes and can disable mode switching', () => {
  const selected = renderChat([], { permissionMode: 'ask', workMode: 'plan_execute' })
  assert.match(selected, /aria-label="选择权限模式：询问"/)
  assert.match(selected, />询问</)
  assert.match(selected, /aria-label="选择任务模式：规划并执行"/)
  assert.match(selected, />规划并执行</)
  const disabled = renderChat([], {
    disablePermissionModeSelect: true,
    disableWorkModeSelect: true
  })
  const permissionButton = disabled.match(
    /<button[^>]*aria-label="选择权限模式：自动批准"[^>]*>/
  )?.[0]
  const workButton = disabled.match(/<button[^>]*aria-label="选择任务模式：自动"[^>]*>/)?.[0]
  assert.ok(permissionButton)
  assert.ok(workButton)
  assert.match(permissionButton, /disabled/)
  assert.match(workButton, /disabled/)
})

test('chat view shows only retry for failed user message turns', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'run-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:00.000Z'
    },
    {
      id: 'run-failed',
      role: 'run',
      event: 'failed',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:03.000Z'
    },
    { id: 'error-1', role: 'error', content: 'Provider failed', runId: 'run-1' }
  ])

  assert.match(markup, /aria-label="重试消息"/)
  assert.doesNotMatch(markup, /aria-label="复制消息"/)
  assert.doesNotMatch(markup, /aria-label="编辑消息"/)
})

test('chat view extracts suggested next action placeholders from assistant messages', () => {
  assert.equal(
    suggestedNextActionPlaceholderFromMessages([
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '完成。\n\n推荐下一步：\n- 运行 notebook 并检查图表。'
      }
    ]),
    '运行 notebook 并检查图表。'
  )
  assert.equal(
    suggestedNextActionPlaceholderFromMessages([
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Done.\n\nRecommended next steps, in order: (1) run the visual pass.'
      }
    ]),
    'run the visual pass.'
  )
  assert.equal(
    suggestedNextActionPlaceholderFromMessages([
      {
        id: 'user-1',
        role: 'user',
        content: 'Y轴超过30的按30算，重新调整火山图'
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已完成。3 个火山图 cell 全部调整。Notebook 已重新执行验证，0 错误。'
      }
    ]),
    null
  )
})

test('chat view prompts recharge instead of provider configuration for billing failures', () => {
  const markup = renderChatError(
    '402 Insufficient Balance\nInsufficient Balance (type=unknown_error param=invalid_request_error)'
  )

  assert.match(markup, /账户余额不足/)
  assert.match(markup, /充值/)
  assert.doesNotMatch(markup, /原始错误/)
  assert.doesNotMatch(markup, /Insufficient Balance/)
  assert.match(markup, /去配置 Provider/)
})

test('chat view folds processing steps once the assistant answer is available', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'thinking-1',
      role: 'thinking',
      content: 'I should inspect the project first.',
      createdAt: '2026-09-07T00:00:00.000Z',
      completedAt: '2026-09-07T00:00:01.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'rg provider',
      argsJson: '{"cmd":"rg provider"}',
      output: 'provider hit',
      status: 'done',
      createdAt: '2026-09-07T00:00:01.000Z',
      completedAt: '2026-09-07T00:00:02.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'npm test',
      argsJson: '{"cmd":"npm test"}',
      output: 'all pass',
      status: 'done',
      createdAt: '2026-09-07T00:00:02.000Z',
      completedAt: '2026-09-07T00:00:04.000Z',
      durationMs: 2000
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '最终回复',
      createdAt: '2026-09-07T00:00:04.000Z'
    }
  ])

  assert.match(markup, /已完成，总共用时 4 秒/)
  assert.match(markup, /最终回复/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.doesNotMatch(markup, /I should inspect/)
  assert.doesNotMatch(markup, /rg provider/)
})

test('chat view wraps segmented processing in one fold per user turn', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '画图' },
    {
      id: 'thinking-1',
      role: 'thinking',
      content: '先检查 R 环境。',
      createdAt: '2026-09-07T00:00:00.000Z',
      completedAt: '2026-09-07T00:00:01.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'R --version',
      argsJson: '{"cmd":"R --version"}',
      output: 'R 4.4.2',
      status: 'done',
      createdAt: '2026-09-07T00:00:01.000Z',
      completedAt: '2026-09-07T00:00:02.000Z',
      durationMs: 1000
    },
    {
      id: 'assistant-progress-1',
      role: 'assistant',
      content: 'R 可用，继续看数据。',
      createdAt: '2026-09-07T00:00:03.000Z'
    },
    {
      id: 'thinking-2',
      role: 'thinking',
      content: '选择 use_data.json。',
      createdAt: '2026-09-07T00:00:03.000Z',
      completedAt: '2026-09-07T00:00:04.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'read',
      argsPreview: 'use_data.json',
      argsJson: '{"path":"use_data.json"}',
      output: '{"rows":284}',
      status: 'done',
      createdAt: '2026-09-07T00:00:04.000Z',
      completedAt: '2026-09-07T00:00:05.000Z',
      durationMs: 1000
    },
    {
      id: 'assistant-final',
      role: 'assistant',
      content: '完成。产物是 stacked_bar.png。',
      createdAt: '2026-09-07T00:00:06.000Z'
    }
  ])

  assert.equal(markup.match(/已完成，总共用时/g)?.length ?? 0, 1)
  assert.match(markup, /已完成，总共用时 6 秒/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.match(markup, /完成。产物是 stacked_bar.png。/)
  assert.doesNotMatch(markup, /R 可用，继续看数据。/)
  assert.doesNotMatch(markup, /R --version/)
  assert.doesNotMatch(markup, /use_data.json/)
})

test('chat view keeps processing group neutral when a nested tool failed', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'curl example',
      argsJson: '{"cmd":"curl example"}',
      output: 'failed',
      status: 'error',
      createdAt: '2026-09-07T00:00:00.000Z',
      completedAt: '2026-09-07T00:00:01.000Z',
      durationMs: 1000
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '换个方式继续。',
      createdAt: '2026-09-07T00:00:02.000Z'
    }
  ])

  assert.match(markup, /已完成，总共用时 2 秒/)
  assert.match(markup, /aria-label="展开处理过程"/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.doesNotMatch(markup, /aria-label="失败"/)
  assert.doesNotMatch(markup, /curl example/)
})

test('chat view keeps in-flight processing folded with a spinner before the assistant answer', () => {
  const markup = withMockedNow('2026-09-07T00:00:05.000Z', () =>
    renderChat([
      { id: 'user-1', role: 'user', content: '查一下' },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'shell',
        argsPreview: 'rg provider',
        argsJson: '{"cmd":"rg provider"}',
        output: '',
        status: 'running',
        createdAt: '2026-09-07T00:00:00.000Z'
      }
    ])
  )

  assert.match(markup, /正在处理，已耗时 5 秒/)
  assert.match(markup, /aria-label="展开处理过程"/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.doesNotMatch(markup, /rg provider/)
  assert.match(markup, /aria-label="执行中"/)
  assert.match(markup, /role="progressbar"/)
  assert.doesNotMatch(markup, />执行中</)
})

test('active outer processing fold uses MetaBalls while the run is in progress', () => {
  const markup = renderChat(
    [
      { id: 'user-1', role: 'user', content: '查一下' },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'shell',
        argsPreview: 'rg provider',
        argsJson: '{"cmd":"rg provider"}',
        output: '',
        status: 'running',
        createdAt: '2026-09-07T00:00:00.000Z'
      }
    ],
    { isGenerating: true }
  )

  assert.match(markup, /data-phi-meta-balls-loader="true"/)
  assert.match(markup, /<canvas\b/)
  assert.equal((markup.match(/data-phi-meta-balls-loader/g) ?? []).length, 1)
  assert.match(markup, /aria-label="展开处理过程"/)
})

test('chat view keeps streaming progress text inside the active processing fold', () => {
  const markup = withMockedNow('2026-09-07T00:00:05.000Z', () =>
    renderChat(
      [
        { id: 'user-1', role: 'user', content: '分析 notebook' },
        {
          id: 'thinking-1',
          role: 'thinking',
          content: '先确认 notebook 状态。',
          createdAt: '2026-09-07T00:00:00.000Z',
          completedAt: '2026-09-07T00:00:02.000Z',
          durationMs: 2000
        },
        {
          id: 'assistant-progress-1',
          role: 'assistant',
          content: '当前正在补充分析代码。',
          createdAt: '2026-09-07T00:00:03.000Z'
        }
      ],
      { isGenerating: true, currentRunStartedAt: '2026-09-07T00:00:00.000Z' }
    )
  )

  assert.match(markup, /正在处理，已耗时 5 秒/)
  assert.match(markup, /aria-label="展开处理过程"/)
  assert.doesNotMatch(markup, /当前正在补充分析代码。/)
})

test('chat view uses the active run start time for running processing totals', () => {
  const markup = withMockedNow('2026-09-07T00:00:30.000Z', () =>
    renderChat(
      [
        { id: 'user-1', role: 'user', content: '查一下' },
        {
          id: 'tool-1',
          role: 'tool',
          toolName: 'shell',
          argsPreview: 'curl data',
          argsJson: '{"cmd":"curl data"}',
          output: '',
          status: 'running',
          createdAt: '2026-09-07T00:00:20.000Z'
        }
      ],
      {
        isGenerating: true,
        currentRunStartedAt: '2026-09-07T00:00:00.000Z'
      }
    )
  )

  assert.match(markup, /正在处理，已耗时 30 秒/)
  assert.doesNotMatch(markup, /正在处理，已耗时 10 秒/)
})

test('chat view keeps the earliest turn start time when an active continuation run starts', () => {
  const markup = withMockedNow('2026-09-07T00:05:20.000Z', () =>
    renderChat(
      [
        { id: 'user-1', role: 'user', content: '执行计划' },
        {
          id: 'run-1-start',
          role: 'run',
          event: 'started',
          runId: 'run-1',
          createdAt: '2026-09-07T00:00:00.000Z'
        },
        {
          id: 'run-1-done',
          role: 'run',
          event: 'completed',
          runId: 'run-1',
          createdAt: '2026-09-07T00:00:30.000Z',
          durationMs: 30_000
        },
        {
          id: 'run-2-start',
          role: 'run',
          event: 'started',
          runId: 'run-2',
          createdAt: '2026-09-07T00:05:00.000Z'
        },
        {
          id: 'tool-2',
          role: 'tool',
          toolName: 'read',
          argsPreview: 'summary.txt',
          argsJson: '{"path":"summary.txt"}',
          output: '',
          status: 'running',
          createdAt: '2026-09-07T00:05:05.000Z'
        }
      ],
      {
        isGenerating: true,
        currentRunStartedAt: '2026-09-07T00:05:00.000Z'
      }
    )
  )

  assert.match(markup, /正在处理，已耗时 5 分钟 20 秒/)
  assert.doesNotMatch(markup, /正在处理，已耗时 20 秒/)
})

test('chat view shows grouped running tool calls with a spinner instead of status text', () => {
  const markup = withMockedNow('2026-09-07T00:00:05.000Z', () =>
    renderChat([
      { id: 'user-1', role: 'user', content: '查一下' },
      {
        id: 'tool-1',
        role: 'tool',
        toolName: 'shell',
        argsPreview: 'web_search LCI cohort',
        argsJson: '{"cmd":"web_search LCI cohort"}',
        output: '',
        status: 'running',
        createdAt: '2026-09-07T00:00:00.000Z'
      },
      {
        id: 'tool-2',
        role: 'tool',
        toolName: 'shell',
        argsPreview: 'web_search TIGER-LC',
        argsJson: '{"cmd":"web_search TIGER-LC"}',
        output: '',
        status: 'running',
        createdAt: '2026-09-07T00:00:02.000Z'
      }
    ])
  )

  assert.match(markup, /正在处理，已耗时 5 秒/)
  assert.match(markup, /aria-label="执行中"/)
  assert.match(markup, /aria-label="展开处理过程"/)
  assert.match(markup, /role="progressbar"/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.doesNotMatch(markup, /web_search LCI cohort/)
  assert.doesNotMatch(markup, /正在运行 2 个命令/)
  assert.doesNotMatch(markup, /Ran 2 commands/)
})

test('chat view keeps the outer processing header to elapsed status only', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'thinking-1',
      role: 'thinking',
      content: '先思考。',
      createdAt: '2026-09-07T00:00:00.000Z',
      completedAt: '2026-09-07T00:00:01.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-read',
      role: 'tool',
      toolName: 'read',
      argsPreview: 'src/App.tsx',
      argsJson: '{"path":"src/App.tsx"}',
      output: '',
      status: 'done',
      createdAt: '2026-09-07T00:00:01.000Z',
      completedAt: '2026-09-07T00:00:02.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-edit',
      role: 'tool',
      toolName: 'edit',
      argsPreview: 'src/App.tsx',
      argsJson: '{"path":"src/App.tsx"}',
      output: '',
      status: 'done',
      createdAt: '2026-09-07T00:00:02.000Z',
      completedAt: '2026-09-07T00:00:03.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-command',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'npm test',
      argsJson: '{"cmd":"npm test"}',
      output: 'pass',
      status: 'done',
      createdAt: '2026-09-07T00:00:03.000Z',
      completedAt: '2026-09-07T00:00:04.000Z',
      durationMs: 1000
    },
    {
      id: 'tool-search',
      role: 'tool',
      toolName: 'web_search',
      argsPreview: 'MUI icon docs',
      argsJson: '{"query":"MUI icon docs"}',
      output: 'result',
      status: 'done',
      createdAt: '2026-09-07T00:00:04.000Z',
      completedAt: '2026-09-07T00:00:05.000Z',
      durationMs: 1000
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '最终回复',
      createdAt: '2026-09-07T00:00:05.000Z'
    }
  ])

  assert.match(markup, /已完成，总共用时 5 秒/)
  assert.doesNotMatch(markup, /处理过程：/)
  assert.doesNotMatch(markup, /aria-label="思考"/)
  assert.doesNotMatch(markup, /aria-label="读取文件"/)
  assert.doesNotMatch(markup, /aria-label="编辑文件"/)
  assert.doesNotMatch(markup, /aria-label="运行命令"/)
  assert.doesNotMatch(markup, /aria-label="搜索"/)
})

test('chat view uses restored run lifecycle timestamps for completed processing totals', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'run-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:00.000Z'
    },
    {
      id: 'thinking-1',
      role: 'thinking',
      content: '这段思考耗时较长。',
      completedAt: '2026-09-07T00:00:20.000Z',
      durationMs: 15000
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'curl data',
      argsJson: '{"cmd":"curl data"}',
      output: 'ok',
      status: 'done',
      createdAt: '2026-09-07T00:00:20.000Z',
      completedAt: '2026-09-07T00:00:22.000Z',
      durationMs: 2000
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '最终回复',
      createdAt: '2026-09-07T00:00:25.000Z'
    },
    {
      id: 'run-end',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:40.000Z'
    }
  ])

  assert.match(markup, /已完成，总共用时 40 秒/)
  assert.doesNotMatch(markup, /已完成，总共用时 22 秒/)
  assert.match(markup, /最终回复/)
})

test('chat view prefers persisted run duration over equal lifecycle timestamps', () => {
  const markup = renderChat([
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'run-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '完成',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      id: 'run-end',
      role: 'run',
      event: 'completed',
      runId: 'run-1',
      createdAt: '2026-09-07T00:00:10.000Z',
      durationMs: 43000
    }
  ])

  assert.match(markup, /已完成，总共用时 43 秒/)
  assert.doesNotMatch(markup, /已完成，总共用时 0 秒/)
})

test('chat view hides a leading empty run lifecycle before the first user message', () => {
  const markup = renderChat([
    {
      id: 'run-start',
      role: 'run',
      event: 'started',
      runId: 'run-empty',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    {
      id: 'run-end',
      role: 'run',
      event: 'completed',
      runId: 'run-empty',
      createdAt: '2026-09-07T00:00:10.000Z'
    },
    { id: 'user-1', role: 'user', content: '查一下' },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '完成',
      createdAt: '2026-09-07T00:00:11.000Z'
    }
  ])

  assert.doesNotMatch(markup, /已完成，总共用时 0 秒/)
  assert.match(markup, /查一下/)
  assert.match(markup, /完成/)
})

test('thinking block shows elapsed time when folded and hides content until expanded', () => {
  const markup = renderThinkingBlock('这是一段很长的内部思考内容。', 4000)
  const statusIcon = markup.indexOf('data-phi-thinking-icon="true"')
  const title = markup.lastIndexOf('思考了 4 s')
  const chevron = markup.indexOf('data-phi-thinking-chevron="true"')

  assert.match(markup, /思考了 4 s/)
  assert.ok(statusIcon >= 0 && statusIcon < title && title < chevron)
  assert.match(markup, /data-phi-thinking-status="complete"/)
  assert.match(markup, /aria-expanded="false"/)
  assert.match(markup, /aria-label="思考"/)
  assert.doesNotMatch(markup, /这是一段很长的内部思考内容/)
})

test('tool rows show line counts only for real diffs and explain deletions', () => {
  const ordinaryOutput = renderToolCall({
    id: 'tool-list',
    role: 'tool',
    toolName: 'bash',
    argsPreview: 'list results',
    argsJson: '{}',
    output: '- First result\n- Second result',
    status: 'done'
  })
  const diffOutput = renderToolCall({
    id: 'tool-diff',
    role: 'tool',
    toolName: 'bash',
    argsPreview: 'git diff',
    argsJson: '{}',
    output: '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new',
    status: 'done'
  })

  assert.doesNotMatch(ordinaryOutput, /删除 2 行/)
  assert.match(diffOutput, /title="新增 1 行，删除 1 行"/)
})

test('thinking stays folded while running until the user expands it', () => {
  const empty = renderThinkingBlock('', 0, true)
  const streaming = renderThinkingBlock('正在检查结果。', 2000, true)

  assert.match(empty, /data-phi-thinking-status="running"/)
  assert.match(empty, /aria-expanded="false"/)
  assert.match(streaming, /data-phi-thinking-status="running"/)
  assert.match(streaming, /aria-expanded="false"/)
  assert.match(streaming, /正在思考…/)
  assert.doesNotMatch(streaming, /正在检查结果。/)
})

test('only the latest thinking step in an active processing group is running', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatProcessingGroup, {
        items: [
          { id: 'thinking-earlier', role: 'thinking', content: '之前的分析。', durationMs: 1000 },
          { id: 'thinking-current', role: 'thinking', content: '正在分析。', durationMs: 2000 }
        ],
        isActive: true,
        focusRequest: { itemId: 'thinking-current', nonce: 1 },
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )

  assert.equal((markup.match(/data-phi-thinking-status="complete"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-thinking-status="running"/g) ?? []).length, 1)
  assert.match(markup, /正在思考…/)
})

test('intermediate assistant summaries inside processing folds omit the copy button while final replies keep it', () => {
  const processingMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatProcessingGroup, {
        items: [
          { id: 'thinking-1', role: 'thinking', content: '检查工作区。', durationMs: 2000 },
          {
            id: 'assistant-progress-1',
            role: 'assistant',
            content:
              '工作区只有 graph_traversal.py，没有临床数据。先确定数据基础与分析目标，再写方案。'
          }
        ],
        focusRequest: { itemId: 'assistant-progress-1', nonce: 1 },
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )

  assert.match(processingMarkup, /先确定数据基础与分析目标，再写方案。/)
  assert.doesNotMatch(processingMarkup, /aria-label="复制消息"/)
  assert.doesNotMatch(processingMarkup, /data-phi-assistant-message-actions="true"/)

  const chatMarkup = renderChat([
    { id: 'user-1', role: 'user', content: '开始分析' },
    { id: 'assistant-progress-1', role: 'assistant', content: '中间总结内容。' },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'read',
      argsPreview: 'data.csv',
      argsJson: '{"path":"data.csv"}',
      output: 'ok',
      status: 'done'
    },
    { id: 'assistant-final', role: 'assistant', content: '最终回复内容。' }
  ])

  assert.match(chatMarkup, /最终回复内容。/)
  assert.equal(
    (chatMarkup.match(/<div\b[^>]*data-phi-assistant-message-actions="true"/g) ?? []).length,
    1
  )
})

test('outer processing chevron follows its summary while nested chevrons reveal on hover', () => {
  const outer = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatProcessingGroup, {
        items: [{ id: 'thinking-outer', role: 'thinking', content: '思考中', durationMs: 1000 }],
        startedAtMs: 0,
        completedAtMs: 1000,
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )
  const emptyOuter = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ChatProcessingGroup, {
        items: [],
        failed: true,
        startedAtMs: 0,
        completedAtMs: 1000,
        onGoSettings: () => undefined,
        onOpenBackgroundJobs: () => undefined
      })
    )
  )
  const nested = renderThinkingBlock('已完成的思考。', 1000)

  assert.match(outer, /flex:0 1 auto/)
  assert.ok(outer.indexOf('已完成') < outer.indexOf('data-phi-outer-fold-chevron="true"'))
  assert.match(emptyOuter, /role="status"/)
  assert.doesNotMatch(emptyOuter, /data-phi-outer-fold-chevron="true"/)
  assert.match(nested, /\.phi-nested-fold-chevron\{opacity:0/)
  assert.match(nested, /:hover \.phi-nested-fold-chevron,/)
  assert.match(nested, /:focus-within \.phi-nested-fold-chevron\{opacity:1/)
  assert.match(nested, /:hover\{color:/)
  assert.doesNotMatch(nested, /:hover\{background-color:/)
})

test('tool rows classify common actions with distinct icons', () => {
  assert.equal(toolActionKind('read', 'src/App.tsx', '{"path":"src/App.tsx"}'), 'read')
  assert.equal(toolActionKind('write', 'src/App.tsx', '{"path":"src/App.tsx"}'), 'edit')
  assert.equal(toolActionKind('bash', 'npm test', '{"cmd":"npm test"}'), 'command')
  assert.equal(toolActionKind('bash', 'rg provider', '{"cmd":"rg provider"}'), 'command')
  assert.equal(
    toolActionKind('eval', 'import pandas as pd', '{"code":"import pandas as pd"}'),
    'python'
  )
  assert.equal(
    toolActionKind('bash', 'curl https://example.com', '{"cmd":"curl https://example.com"}'),
    'command'
  )
  assert.equal(toolActionKind('web_search', 'MUI icon docs', '{"query":"MUI icon docs"}'), 'search')
  assert.equal(
    toolActionKind('read', 'https://example.com', '{"url":"https://example.com"}'),
    'web'
  )
  assert.equal(
    toolActionKind('notebook_run_cell', 'eda.ipynb', '{"path":"eda.ipynb","cellId":"cell-2"}'),
    'notebook'
  )

  const markup = renderToolCall({
    id: 'tool-1',
    role: 'tool',
    toolName: 'bash',
    argsPreview: 'npm test',
    argsJson: '{"cmd":"npm test"}',
    output: 'pass',
    status: 'done'
  })

  assert.match(markup, /aria-label="运行命令"/)
  assert.match(markup, /执行命令/)
  assert.doesNotMatch(markup, /npm test/)

  const pythonMarkup = renderToolCall({
    id: 'tool-python',
    role: 'tool',
    toolName: 'eval',
    argsPreview: 'import pandas as pd import numpy as np from scipy import stats',
    argsJson: '{"code":"import pandas as pd\\nimport numpy as np\\nfrom scipy import stats"}',
    output: 'ok',
    status: 'done'
  })

  assert.match(pythonMarkup, /aria-label="执行 Python 代码"/)
  assert.match(pythonMarkup, /执行 Python 代码/)
  assert.doesNotMatch(pythonMarkup, /import pandas/)
  assert.doesNotMatch(pythonMarkup, />eval</)

  const pythonGroupMarkup = renderToolGroup([
    {
      id: 'tool-python',
      role: 'tool',
      toolName: 'eval',
      argsPreview: 'import pandas as pd import numpy as np from scipy import stats',
      argsJson: '{"code":"import pandas as pd\\nimport numpy as np\\nfrom scipy import stats"}',
      output: 'ok',
      status: 'done'
    }
  ])

  assert.match(pythonGroupMarkup, /已执行 Python 代码/)
  assert.doesNotMatch(pythonGroupMarkup, /import pandas/)

  const notebookMarkup = renderToolCall({
    id: 'tool-notebook',
    role: 'tool',
    toolName: 'notebook_run_cell',
    argsPreview: 'eda.ipynb',
    argsJson: '{"path":"eda.ipynb","cellId":"cell-2"}',
    output: 'Ran Cell 2',
    status: 'done',
    notebook: {
      kind: 'notebook_cell_executed',
      relativePath: 'eda.ipynb',
      cellNumber: 2,
      cellId: 'cell-2',
      cellType: 'code',
      executionState: 'idle',
      executionCount: 7,
      summary: 'Ran Cell 2'
    }
  })

  assert.match(notebookMarkup, /aria-label="分析"/)
  assert.match(notebookMarkup, /已运行 Cell/)
  assert.match(notebookMarkup, /Cell 2/)
  assert.match(notebookMarkup, /eda\.ipynb/)
  assert.doesNotMatch(notebookMarkup, /cell-2/)
  assert.doesNotMatch(notebookMarkup, />notebook\.run_cell</)
  assert.doesNotMatch(notebookMarkup, /aria-label="跳转到 cell"/)

  const notebookJumpMarkup = renderToolCall(
    {
      id: 'tool-notebook',
      role: 'tool',
      toolName: 'notebook_update_cell',
      argsPreview: 'eda.ipynb',
      argsJson: '{"path":"eda.ipynb","cellId":"cell-2"}',
      output: 'Updated Cell 2',
      status: 'done',
      notebook: {
        kind: 'notebook_cell_updated',
        path: '/project/eda.ipynb',
        relativePath: 'eda.ipynb',
        cellNumber: 2,
        cellId: 'cell-2',
        cellType: 'code',
        summary: 'Updated Cell 2'
      }
    },
    {
      onJumpToNotebookCell: () => undefined
    }
  )

  assert.match(notebookJumpMarkup, /aria-label="跳转到 cell"/)

  const notebookGroupMarkup = renderToolGroup([
    {
      id: 'tool-notebook',
      role: 'tool',
      toolName: 'notebook_save',
      argsPreview: 'eda.ipynb',
      argsJson: '{"path":"eda.ipynb"}',
      output: 'Saved eda.ipynb',
      status: 'done',
      notebook: {
        kind: 'notebook_saved',
        relativePath: 'eda.ipynb',
        summary: 'Saved eda.ipynb'
      }
    }
  ])

  assert.match(notebookGroupMarkup, /已操作 Notebook/)

  const groupMarkup = renderToolGroup([
    {
      id: 'tool-read',
      role: 'tool',
      toolName: 'read',
      argsPreview: 'src/App.tsx',
      argsJson: '{"path":"src/App.tsx"}',
      output: '',
      status: 'done'
    },
    {
      id: 'tool-edit',
      role: 'tool',
      toolName: 'edit',
      argsPreview: 'src/App.tsx',
      argsJson: '{"path":"src/App.tsx"}',
      output: '',
      status: 'done'
    },
    {
      id: 'tool-command',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'npm test',
      argsJson: '{"cmd":"npm test"}',
      output: 'pass',
      status: 'done'
    },
    {
      id: 'tool-search',
      role: 'tool',
      toolName: 'web_search',
      argsPreview: 'MUI icon docs',
      argsJson: '{"query":"MUI icon docs"}',
      output: 'result',
      status: 'done'
    }
  ])

  assert.match(groupMarkup, /aria-label="完成"/)
  assert.doesNotMatch(groupMarkup, /aria-label="读取文件"|aria-label="编辑文件"/)
  assert.doesNotMatch(groupMarkup, /aria-label="运行命令"|aria-label="搜索"/)
})

test('tool rows use one leading icon for either action type or active status', () => {
  const base = {
    id: 'tool-status',
    role: 'tool' as const,
    toolName: 'bash',
    argsPreview: 'sleep 1',
    argsJson: '{"cmd":"sleep 1"}',
    output: ''
  }
  const done = renderToolCall({ ...base, status: 'done' })
  const running = renderToolCall({ ...base, status: 'running' })
  const failed = renderToolCall({ ...base, status: 'error' })

  assert.match(done, /aria-label="运行命令"/)
  assert.doesNotMatch(done, /aria-label="完成"/)
  assert.match(running, /aria-label="执行中"/)
  assert.doesNotMatch(running, /aria-label="运行命令"/)
  assert.match(failed, /aria-label="失败"/)
  assert.doesNotMatch(failed, /aria-label="运行命令"/)

  const runningGroup = renderToolGroup([
    { ...base, id: 'tool-1', status: 'running' },
    { ...base, id: 'tool-2', status: 'done' }
  ])
  assert.match(runningGroup, /aria-label="执行中"/)
  assert.doesNotMatch(runningGroup, /aria-label="运行命令"/)
})

test('tool group keeps the aggregate row neutral when one child failed', () => {
  const markup = renderToolGroup([
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'curl example',
      argsJson: '{"cmd":"curl example"}',
      output: 'failed',
      status: 'error'
    },
    {
      id: 'tool-2',
      role: 'tool',
      toolName: 'shell',
      argsPreview: 'curl fallback',
      argsJson: '{"cmd":"curl fallback"}',
      output: 'ok',
      status: 'done'
    }
  ])

  assert.match(markup, /已执行 2 条命令/)
  assert.match(markup, /aria-label="工具调用"/)
  assert.doesNotMatch(markup, /命令运行失败/)
  assert.doesNotMatch(markup, /aria-label="失败"/)
  assert.doesNotMatch(markup, /curl example/)
  assert.doesNotMatch(markup, /curl fallback/)
})

test('chat view shows current permission mode in the composer', () => {
  const markup = renderChat([], { permissionMode: 'ask' })

  assert.match(markup, />询问</)
  assert.match(markup, /aria-label="选择权限模式：询问"/)
})

test('chat view shows add-context control, permission mode, then task mode on the right', () => {
  const markup = renderChat([])

  assert.match(
    markup,
    /aria-label="添加文件和资源引用"[\s\S]*aria-label="选择权限模式：自动批准"[\s\S]*aria-label="选择任务模式：自动"/
  )
})

test('chat view uses the suggested next action as a passive placeholder and omits it from the final reply', () => {
  assert.equal(
    stripSuggestedNextActionFromText(
      '模型实现可回收预设效应。\n\n推荐下一步：把真实队列 CSV 放入工作区，运行 `Rscript analysis.R` 做首轮分析。'
    ),
    '模型实现可回收预设效应。'
  )
  assert.equal(
    stripSuggestedNextActionFromText('完成。\n\n推荐下一步：\n- 运行 notebook 并检查图表。'),
    '完成。'
  )
  assert.equal(
    stripSuggestedNextActionFromText('推荐下一步：单独一行时保留原文。'),
    '推荐下一步：单独一行时保留原文。'
  )

  const markup = renderChat([
    {
      id: 'assistant-1',
      role: 'assistant',
      content:
        '模型实现可回收预设效应。\n\n推荐下一步：把真实队列 CSV 放入工作区，运行 `Rscript analysis.R` 做首轮分析。'
    }
  ])

  assert.match(markup, /模型实现可回收预设效应。/)
  assert.doesNotMatch(markup, /推荐下一步/)
  assert.match(markup, /data-phi-placeholder-kind="suggested-next-action"/)
  assert.doesNotMatch(
    readFileSync('src/renderer/src/features/chat/ChatView.tsx', 'utf8'),
    /applySuggestedNextAction|onMouseDown=\{applySuggestedNextAction\}/
  )
})

test('chat composer places context usage between the provider and send controls', () => {
  const markup = renderChat([], {
    contextUsageTarget: {
      sessionPath: 'phi-session:session-a',
      phiSessionId: 'session-a',
      sessionGeneration: 0
    }
  })

  assert.match(markup, /data-phi-context-usage="unavailable"/)
  assert.match(markup, /正在读取上下文/)
  const modelPosition = markup.indexOf('aria-label="选择模型')
  const contextPosition = markup.indexOf('data-phi-context-usage="unavailable"')
  const sendPosition = markup.indexOf('data-phi-composer-action="send"')
  assert.ok(modelPosition >= 0 && modelPosition < contextPosition && contextPosition < sendPosition)
  assert.doesNotMatch(markup, /aria-label="压缩当前会话上下文"|aria-label="自动压缩设置"/)
})

test('finished background jobs render as one clickable line without the stored details', () => {
  const markup = renderChat([
    {
      id: 'wrapper-done',
      role: 'warning',
      content: 'Wrapper 运行已完成\n输出目录：/data/qc\n运行编号：wrun_abc',
      backgroundJobNotice: { state: 'completed' }
    }
  ])

  assert.match(markup, /<button[^>]*>Wrapper 运行已完成 · 查看后台任务<\/button>/)
  assert.doesNotMatch(markup, /\/data\/qc|wrun_abc/)
})

test('cancelled background job notice uses neutral color instead of success green', () => {
  const markup = renderChat([
    {
      id: 'wrapper-done',
      role: 'warning',
      content: 'Wrapper 运行已完成',
      backgroundJobNotice: { state: 'completed' }
    },
    {
      id: 'wrapper-cancelled',
      role: 'warning',
      content: 'Wrapper 运行已取消',
      backgroundJobNotice: { state: 'cancelled' }
    },
    {
      id: 'wrapper-failed',
      role: 'warning',
      content: 'Wrapper 运行失败',
      backgroundJobNotice: { state: 'failed' }
    }
  ])

  assert.match(
    markup,
    /<button[^>]*MuiButton-colorPrimary[^>]*>Wrapper 运行已完成 · 查看后台任务<\/button>/
  )
  assert.match(
    markup,
    /<button[^>]*MuiButton-colorInherit[^>]*>Wrapper 运行已取消 · 查看后台任务<\/button>/
  )
  assert.doesNotMatch(
    markup,
    /<button[^>]*MuiButton-colorPrimary[^>]*>Wrapper 运行已取消 · 查看后台任务<\/button>/
  )
  assert.match(
    markup,
    /<button[^>]*MuiButton-colorError[^>]*>Wrapper 运行失败 · 查看后台任务<\/button>/
  )
})

test('chat timeline shows successful compaction as one concise status row', () => {
  const markup = renderChat([
    {
      id: 'compact-1',
      role: 'warning',
      content: '上下文已压缩，较早内容已汇总给模型；聊天时间线会继续保留可见历史。',
      contextCompaction: {
        action: 'remote',
        tokensBefore: 24000,
        tokensAfter: 5000,
        shortSummary: '简短摘要',
        summary: '完整摘要保留所有关键决策。'
      }
    }
  ])

  assert.match(markup, /role="status"[^>]*>/)
  assert.match(markup, />上下文已压缩<\/span>/)
  assert.doesNotMatch(markup, /MuiAlert|<details|查看完整摘要/)
  assert.doesNotMatch(markup, /自动压缩|服务端|tokens|24,000|5,000/)
  assert.doesNotMatch(markup, /较早内容|可见历史|简短摘要|完整摘要保留所有关键决策/)
})

test('chat timeline reports failed compaction cleanly and summarizes timeouts without leaking summary', () => {
  const simpleMarkup = renderChat([
    {
      id: 'compact-2',
      role: 'error',
      content: '上下文压缩失败：已取消',
      contextCompaction: { action: 'handoff', summary: '内部摘要' }
    }
  ])
  assert.match(simpleMarkup, /role="alert"[^>]*>/)
  assert.match(simpleMarkup, /上下文压缩失败：已取消/)
  assert.doesNotMatch(simpleMarkup, /MuiAlert|内部摘要/)

  const timeoutMarkup = renderChat([
    {
      id: 'compact-3',
      role: 'error',
      content:
        "上下文压缩失败：[PHI_KERNEL:INTERNAL] Kernel RPC 'session.compact' timed out after 300000ms.",
      contextCompaction: { action: 'manual', summary: '内部摘要' }
    }
  ])
  assert.match(timeoutMarkup, /错误：/)
  assert.match(timeoutMarkup, /超时（超过 5 分钟未响应）/)
  assert.doesNotMatch(timeoutMarkup, /内部摘要/)

  const shortTimeoutMarkup = renderChat([
    {
      id: 'compact-4',
      role: 'error',
      content: '上下文压缩失败：Request timed out after 30000ms',
      contextCompaction: { action: 'manual', summary: '内部摘要' }
    }
  ])
  assert.match(shortTimeoutMarkup, /超时（超过 30 秒未响应）/)
})

test('chat view shows an in-progress status row when contextCompacting is true', () => {
  const markup = renderChat([], { contextCompacting: true })

  assert.match(markup, /role="status"[^>]*aria-live="polite"/)
  assert.match(markup, /正在压缩…/)
})

test('chat view does not reuse the previous user action when the assistant only reports completion', () => {
  const markup = renderChat([
    {
      id: 'user-1',
      role: 'user',
      content: '把 SbatchRunner 接入 runs.ts 的提交流程'
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      content: '已完成，验证通过。'
    }
  ])

  assert.match(markup, /data-phi-placeholder-kind="default"/)
  assert.match(markup, /data-phi-placeholder-kind="default"/)
  assert.doesNotMatch(markup, /placeholder="[^"]*SbatchRunner/)
  assert.doesNotMatch(markup, /data-phi-placeholder-kind="suggested-next-action"/)
})

test('chat view shows full access permission mode in the composer', () => {
  const markup = renderChat([], { permissionMode: 'full' })

  assert.match(markup, />完全访问</)
  assert.match(markup, /aria-label="选择权限模式：完全访问"/)
})

test('chat view uses icon-only composer controls when file preview is open', () => {
  const markup = renderChat([], { compactComposerControls: true })

  assert.match(markup, /data-phi-placeholder-kind="default"/)
  assert.match(markup, /aria-label="选择权限模式：自动批准"/)
  assert.match(markup, /aria-label="选择任务模式：自动"/)
  assert.match(markup, /aria-label="选择模型：Kimi Coding，思考等级：高"/)
  assert.match(markup, /data-phi-model-thinking="true"/)
  assert.doesNotMatch(markup, /aria-label="选择思考等级：高"/)
  assert.match(markup, /data-phi-provider-icon="moonshot"/)
  assert.match(markup, /data-phi-provider-icon="moonshot"[\s\S]*<svg/)
  const compactModelButton = markup.match(
    /<button[^>]*data-phi-model-thinking="true"[^>]*>[\s\S]*?<\/button>/
  )?.[0]
  assert.ok(compactModelButton)
  assert.equal((compactModelButton.match(/<svg\b/g) ?? []).length, 1)
  assert.match(markup, /data-phi-composer-action="send" data-phi-composer-size="32"/)
  assert.doesNotMatch(markup, />权限 自动</)
  assert.doesNotMatch(markup, />高</)
  assert.doesNotMatch(markup, />Kimi Coding</)
  assert.doesNotMatch(markup, /输入消息，Enter 发送/)
})

test('Cursor models display the Cursor provider icon', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(ProviderModelIcon, { providerId: 'cursor' })
    )
  )

  assert.match(markup, /data-phi-provider-icon="cursor"/)
  assert.match(markup, /aria-label="Cursor"[\s\S]*<svg/)
})

test('composer buttons stay fixed on hover and use matching action icon sizes', () => {
  const surface = composerSurfaceSx({ compact: false, dragActive: false })
  assert.match(JSON.stringify(surface), /MuiButton-root:hover[^}]*transform":"none"/)

  const source = readFileSync('src/renderer/src/components/chat/ChatComposer.tsx', 'utf8')
  assert.match(source, /<GoPaperAirplane size=\{COMPOSER_ICON_SIZE\}/)
  assert.match(source, /data-phi-stop-mark-size=\{COMPOSER_STOP_MARK_SIZE\}/)
  assert.doesNotMatch(source, /GoSquare/)
  assert.match(
    source,
    /data-phi-composer-action=\{stopping \? 'stopping' : showStop \? 'stop' : 'send'\}/
  )
  assert.match(source, /bgcolor: 'transparent'/)
  assert.doesNotMatch(source, /spinHourglass|GoHourglass/)

  const modelControlSource = readFileSync(
    'src/renderer/src/components/chat/ChatComposerControls.tsx',
    'utf8'
  ).split('export function ModelSelectorControl')[1]
  assert.equal((modelControlSource.match(/disableRipple/g) ?? []).length, 2)
  assert.match(modelControlSource, /'&:hover': \{ bgcolor: 'action.hover' \}/)
  const modelNameAt = modelControlSource.indexOf('{label}')
  const thinkingAt = modelControlSource.indexOf('data-phi-thinking-level')
  const sliderAt = modelControlSource.indexOf('<ThinkingLevelSlider')
  assert.ok(modelNameAt >= 0 && thinkingAt > modelNameAt && sliderAt > thinkingAt)
  assert.match(
    readFileSync('src/renderer/src/components/chat/ComposerThinkingSlider.tsx', 'utf8'),
    /data-phi-thinking-slider="true"/
  )
})

test('the rightmost supported effort lights the composer even below Max', () => {
  const maxModel: ModelOption = {
    providerId: 'cursor',
    modelId: 'max-capable',
    name: 'Max capable',
    thinkingLevels: ['low', 'high', 'max']
  }
  const active = renderChat([], { selectedModel: maxModel, thinkingLevel: 'max' })
  assert.match(active, /data-phi-highest-effort="true"/)
  assert.match(active, /data-phi-prompt-bar-sparkles="active"/)

  const rightmostBelowMax = renderChat([], { thinkingLevel: 'high' })
  assert.match(rightmostBelowMax, /data-phi-highest-effort="true"/)
  assert.match(rightmostBelowMax, /data-phi-prompt-bar-sparkles="active"/)

  const belowRightmost = renderChat([], { selectedModel: maxModel, thinkingLevel: 'high' })
  assert.doesNotMatch(belowRightmost, /data-phi-highest-effort=/)
  assert.match(belowRightmost, /data-phi-prompt-bar-sparkles="inactive"/)
})

test('chat view keeps compact composer icon buttons at the declared outer size', () => {
  const chatViewSource = readFileSync('src/renderer/src/components/chat/ChatComposer.tsx', 'utf8')
  const controlStylesSource = readFileSync(
    'src/renderer/src/components/chat/composerControlStyles.ts',
    'utf8'
  )

  assert.match(
    controlStylesSource,
    /const compactComposerIconButtonSx = \{[\s\S]*?boxSizing: 'border-box'[\s\S]*?p: 0[\s\S]*?\} as const/
  )
  assert.match(chatViewSource, /data-phi-composer-size=\{actionControlSize\}/)
  assert.match(chatViewSource, /boxSizing: 'border-box'[\s\S]*?p: 0/)
})

test('chat view replaces send with a stop control of the same size', () => {
  const compactSendMarkup = renderChat([], { compactComposerControls: true })
  const regularSendMarkup = renderChat([])
  const compactMarkup = renderChat([], { compactComposerControls: true, isGenerating: true })
  const regularMarkup = renderChat([], { isGenerating: true })

  assert.match(compactSendMarkup, /data-phi-composer-action="send"[^>]*data-phi-composer-size="32"/)
  assert.match(compactMarkup, /data-phi-composer-action="stop"[^>]*data-phi-composer-size="32"/)
  assert.match(regularSendMarkup, /data-phi-composer-action="send"[^>]*data-phi-composer-size="40"/)
  assert.match(regularMarkup, /data-phi-composer-action="stop"[^>]*data-phi-composer-size="40"/)
  assert.match(compactMarkup, /data-phi-stop-mark-size="14"/)
  assert.match(regularMarkup, /data-phi-stop-mark-size="14"/)
  assert.equal((regularMarkup.match(/data-phi-composer-action=/g) ?? []).length, 1)
  assert.doesNotMatch(
    regularMarkup,
    /data-phi-composer-action="queue"|data-phi-composer-action="send"/
  )
  assert.match(regularMarkup, /title="运行中，点击停止生成"/)
})

test('manual context compaction offers the existing stop control while no chat run is generating', () => {
  const markup = renderChat([], { isGenerating: false, contextCompacting: true })
  assert.match(markup, /data-phi-composer-action="stop"/)
  assert.match(markup, /aria-label="停止生成"/)
  assert.doesNotMatch(markup, /data-phi-composer-action="send"/)
})

test('subagent execution details live in the temporary conversation, not in the parent card', () => {
  const source = readFileSync(
    'src/renderer/src/features/chat/components/AgentExecutionCard.tsx',
    'utf8'
  )
  assert.doesNotMatch(source, /<Collapse|AgentStepRow|item\.argsJson|item\.finalReport|item\.task/)
  assert.match(source, /onClick=\{\(\) => onOpen\(item\)\}/)
})

test('subagent rows show one leading icon and a conversation navigation chevron', () => {
  const base: AgentExecutionItem = {
    id: 'agent-1',
    role: 'agent_execution',
    agentName: 'Visualization',
    task: 'Revise the boxplot',
    argsPreview: '',
    argsJson: '',
    status: 'done',
    steps: [],
    toolCalls: 43
  }
  const renderAgent = (overrides: Partial<AgentExecutionItem>): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(AgentExecutionCard, {
          item: { ...base, ...overrides },
          onOpen: () => undefined
        })
      )
    )

  const done = renderAgent({ status: 'done' })
  const running = renderAgent({ status: 'running' })
  const backgroundRunning = renderAgent({ status: 'running', background: true })
  const failed = renderAgent({ status: 'error' })
  const cancelled = renderAgent({ status: 'done', cancelled: true })

  assert.match(done, /data-phi-agent-leading-icon="type"/)
  assert.match(done, /alt="Visualization"/)
  assert.doesNotMatch(done, /Revise the boxplot|aria-expanded/)
  assert.match(done, /打开 Visualization 的会话/)
  assert.doesNotMatch(done, /aria-label="完成"/)
  assert.match(done, />完成 · 0 秒/)
  assert.doesNotMatch(done, /data-phi-agent-run-loader=/)
  assert.ok(done.indexOf('委派给') < done.indexOf('data-phi-agent-chevron="true"'))
  assert.match(running, /data-phi-agent-leading-icon="type"/)
  assert.match(running, /data-phi-agent-run-loader="true"/)
  assert.match(running, /role="status" aria-label="运行中"/)
  assert.doesNotMatch(running, />运行中</)
  assert.match(backgroundRunning, /role="status" aria-label="后台运行中"/)
  assert.doesNotMatch(backgroundRunning, />后台运行中</)
  assert.match(failed, /data-phi-agent-leading-icon="status"/)
  assert.match(failed, /aria-label="失败"/)
  assert.match(cancelled, /data-phi-agent-leading-icon="cancelled"/)
  assert.doesNotMatch(cancelled, /aria-label="完成"/)
})

test('chat view keeps next-run controls enabled and shows stop while the current session is busy', () => {
  const markup = renderChat([], { isGenerating: true })

  assert.doesNotMatch(markup, /aria-label="选择模型"[^>]*disabled/)
  assert.doesNotMatch(markup, /aria-label="选择权限模式"[^>]*disabled/)
  assert.match(markup, /Kimi Coding/)
  assert.match(markup, /aria-label="停止生成"/)
  assert.doesNotMatch(markup, /<textarea(?=[^>]*data-phi-focus="chat-input")(?=[^>]*disabled)/)
})

test('chat view renders tool approval inline instead of a modal dialog', () => {
  const markup = renderChat([], {
    pendingApproval: {
      requestId: 'approval-1',
      sessionPath: '/tmp/session.json',
      projectName: 'test',
      cwd: '/tmp/test',
      toolName: 'bash',
      summary: 'which R'
    }
  })

  assert.match(markup, /权限审批/)
  assert.match(markup, /执行终端命令/)
  assert.match(markup, /which R/)
  assert.doesNotMatch(markup, /role="dialog"/)
})

test('pending approval renders every line of a multi-line summary including its path', () => {
  const markup = renderChat([], {
    pendingApproval: {
      requestId: 'approval-multi-line',
      toolName: 'edit',
      summary:
        '修改已读取且未变化的文件。\n/Users/example/project/src/second-line.ts\n保留最后一行。'
    }
  })

  assert.match(markup, /修改已读取且未变化的文件。/)
  assert.match(markup, /\/Users\/example\/project\/src\/second-line\.ts/)
  assert.match(markup, /保留最后一行。/)
})

test('pending approval renders a command longer than 110 characters in full', () => {
  const longCommand = `printf ${'x'.repeat(120)} command-tail`
  const markup = renderChat([], {
    pendingApproval: {
      requestId: 'approval-long-command',
      toolName: 'bash',
      summary: longCommand
    }
  })

  assert.ok(markup.includes(longCommand))
  assert.match(markup, /command-tail/)
})

test('decided approval in the timeline renders only its preview line by default', () => {
  const markup = renderChat([
    {
      id: 'approval-decided',
      role: 'warning',
      content: '已批准 bash',
      approval: {
        status: 'approved',
        toolName: 'bash',
        summary: 'printf preview-line\n/Users/example/project/private-second-line.ts'
      }
    }
  ])

  assert.match(markup, /printf preview-line/)
  assert.match(markup, /aria-expanded="false"/)
  assert.match(markup, /data-phi-approval-icon="approved"/)
  assert.ok(
    markup.indexOf('data-phi-approval-icon="approved"') < markup.indexOf('已批准') &&
      markup.indexOf('printf preview-line') < markup.indexOf('data-phi-approval-chevron="true"')
  )
  assert.match(markup, /\.phi-nested-fold-chevron\{opacity:0/)
  assert.match(markup, /:hover \.phi-approval-preview\{color:/)
  assert.doesNotMatch(markup, /private-second-line\.ts/)
})

test('approval outcomes use one status icon without changing the approval preview', () => {
  for (const status of ['pending', 'denied', 'cancelled'] as const) {
    const markup = renderChat([
      {
        id: `approval-${status}`,
        role: 'warning',
        content: '权限审批',
        approval: { status, toolName: 'bash', summary: 'printf approval-preview' }
      }
    ])

    assert.match(markup, new RegExp(`data-phi-approval-icon="${status}"`))
    assert.match(markup, /printf approval-preview/)
    assert.equal((markup.match(/data-phi-approval-icon=/g) ?? []).length, 1)
  }
})

test('remote specialist approval shows the real host, project and path without the local anchor', () => {
  const markup = renderChat([], {
    pendingApproval: {
      requestId: 'approval-remote',
      sessionPath: '/phi/sessions/remote',
      projectName: 'Cluster project',
      cwd: 'ssh://cluster-a/project',
      toolName: 'edit',
      summary: 'SSH cluster-a · 项目 /project；修改已读取且未变化的文件。\nnote.txt'
    }
  })
  assert.match(markup, /Cluster project/)
  assert.match(markup, /ssh:\/\/cluster-a\/project/)
  assert.match(markup, /note\.txt/)
  assert.match(markup, /修改文件/)
  assert.doesNotMatch(markup, /remote-project-anchors/)
})

test('chat view renders a user input request inline', () => {
  const markup = renderChat([], {
    pendingUserInteraction: {
      requestId: 'input-1',
      questions: [
        {
          header: '目标目录',
          question: '请选择目标目录策略？',
          options: [
            { label: '当前目录', description: '继续使用当前工作目录。' },
            {
              label: '新目录',
              description: '切换到用户指定的新目录。',
              preview: '/tmp/project'
            }
          ]
        },
        {
          header: '数据库',
          question: '偏好哪个通路数据库？',
          options: [
            { label: 'KEGG', description: '通路图最常用。' },
            { label: 'Reactome', description: '人工审核通路。' }
          ]
        }
      ],
      projectName: 'test',
      cwd: '/tmp/test'
    }
  })

  assert.match(markup, /等待用户输入/)
  assert.match(markup, /需要选择/)
  assert.match(markup, /1 \/ 2/)
  assert.doesNotMatch(markup, /第 1 \/ 2 题/)
  assert.match(markup, /目标目录/)
  assert.match(markup, /请选择目标目录策略/)
  assert.match(markup, /当前目录/)
  assert.match(markup, /继续使用当前工作目录。/)
  assert.match(markup, /自定义答案/)
  assert.doesNotMatch(markup, /打开会话/)
  assert.doesNotMatch(markup, /\/tmp\/test/)
  assert.match(markup, /下一步/)
  assert.doesNotMatch(markup, /偏好哪个通路数据库/)
  assert.doesNotMatch(markup, /Reactome/)
  assert.doesNotMatch(markup, /备注/)
  assert.doesNotMatch(markup, /整体备注/)
})

test('chat view shows queued prompts above the composer while a session is busy', () => {
  const markup = renderChat([], {
    isGenerating: true,
    canQueue: true,
    input: '继续下一步',
    queuedPrompts: [{ id: 'queued-1', text: '排队的下一条问题' }]
  })

  assert.match(markup, /data-phi-placeholder-kind="default"/)
  assert.doesNotMatch(markup, /aria-label="加入队列"/)
  assert.match(markup, /aria-label="停止生成"/)
  assert.match(markup, /消息队列/)
  assert.match(markup, /排队中 1 条/)
  assert.match(markup, /排队的下一条问题/)
  assert.match(markup, /aria-label="移除排队消息"/)
})

test('chat view shows a preparing placeholder for a wrapper plan tool call with no planId yet', () => {
  const markup = renderChat([
    { id: 'call-1', role: 'wrapper_plan', toolName: 'wrapper.phi_ngs_fastq_qc', status: 'running' }
  ])

  assert.match(markup, /正在准备 Wrapper 计划/)
})

test('chat view shows an error state for a failed wrapper plan tool call, with no plan metadata leaked', () => {
  const markup = renderChat([
    { id: 'call-1', role: 'wrapper_plan', toolName: 'wrapper.phi_ngs_fastq_qc', status: 'error' }
  ])

  assert.match(markup, /无法创建 Wrapper 计划/)
  // The chat item itself never carries plan detail — only an id once resolved.
  assert.doesNotMatch(markup, /fastq-qc|multiqc|nextflow/i)
})

test('Tab or ArrowRight on an empty input accepts the suggested next action as real text', () => {
  const tab = {
    key: 'Tab',
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false
  }
  const arrowRight = { ...tab, key: 'ArrowRight' }
  assert.equal(
    suggestedNextActionToAccept(tab, '', '列出当前可用的 wrappers'),
    '列出当前可用的 wrappers'
  )
  assert.equal(
    suggestedNextActionToAccept(arrowRight, '', '列出当前可用的 wrappers'),
    '列出当前可用的 wrappers'
  )
  // Only when there is a suggestion and nothing typed yet, and only for plain Tab or ArrowRight.
  assert.equal(suggestedNextActionToAccept(tab, '', null), null)
  assert.equal(suggestedNextActionToAccept(arrowRight, '', null), null)
  assert.equal(suggestedNextActionToAccept(tab, 'draft', '列出当前可用的 wrappers'), null)
  assert.equal(suggestedNextActionToAccept(arrowRight, 'draft', '列出当前可用的 wrappers'), null)
  assert.equal(suggestedNextActionToAccept({ ...tab, key: 'Enter' }, '', 'x'), null)
  assert.equal(suggestedNextActionToAccept({ ...tab, shiftKey: true }, '', 'x'), null)
  assert.equal(suggestedNextActionToAccept({ ...arrowRight, shiftKey: true }, '', 'x'), null)
  assert.equal(suggestedNextActionToAccept({ ...tab, isComposing: true }, '', 'x'), null)
  assert.equal(suggestedNextActionToAccept({ ...arrowRight, isComposing: true }, '', 'x'), null)
})

test('interrupted processing fold shows an inline warning icon and omits the duplicate interrupted notice row', () => {
  const interruptedMarkup = renderChat([
    { id: 'user-1', role: 'user', content: '跑长时间分析' },
    {
      id: 'run-1-start',
      role: 'run',
      event: 'started',
      runId: 'run-1',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      argsPreview: 'Rscript analyze.R',
      argsJson: '{"cmd":"Rscript analyze.R"}',
      output: 'aborted',
      status: 'error',
      createdAt: '2026-12-22T00:00:01.000Z'
    },
    {
      id: 'run-1-end',
      role: 'run',
      event: 'interrupted',
      runId: 'run-1',
      createdAt: '2026-12-22T00:11:13.000Z',
      durationMs: 673_000
    },
    {
      id: 'notice-interrupted',
      role: 'warning',
      noticeKind: 'run_interrupted',
      content: '运行已中断。',
      createdAt: '2026-12-22T00:11:13.000Z'
    }
  ])

  const iconAt = interruptedMarkup.indexOf('data-phi-processing-status-icon="interrupted"')
  const summaryAt = interruptedMarkup.indexOf('已中断，总共用时 11 分钟 13 秒')
  const chevronAt = interruptedMarkup.indexOf('data-phi-outer-fold-chevron="true"')
  assert.ok(iconAt >= 0 && iconAt < summaryAt && summaryAt < chevronAt)
  assert.doesNotMatch(interruptedMarkup, /data-notice-level="warning"/)
  assert.doesNotMatch(interruptedMarkup, /运行已中断/)

  // Completed turns keep no warning icon, and run_failed turns still show their actionable error card.
  const failedMarkup = renderChat([
    { id: 'user-2', role: 'user', content: '查一下' },
    {
      id: 'run-2-start',
      role: 'run',
      event: 'started',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:00.000Z'
    },
    {
      id: 'run-2-failed',
      role: 'run',
      event: 'failed',
      runId: 'run-2',
      createdAt: '2026-12-22T00:00:04.000Z',
      durationMs: 4_000
    },
    { id: 'error-2', role: 'error', content: 'Provider failed', runId: 'run-2' }
  ])
  assert.match(failedMarkup, /data-phi-processing-status-icon="interrupted"/)
  assert.match(failedMarkup, /已中断，总共用时 4 秒/)
  assert.match(failedMarkup, /data-notice-level="error"/)
})

test('composer toolbar never wraps onto two lines and collapses labels to icon-only when compressed', () => {
  const composerSource = readFileSync('src/renderer/src/components/chat/ChatComposer.tsx', 'utf8')
  const editorSource = readFileSync(
    'src/renderer/src/components/chat/ComposerCodeMirrorEditor.tsx',
    'utf8'
  )
  const homeComposerSource = readFileSync(
    'src/renderer/src/features/home/components/HomePromptComposer.tsx',
    'utf8'
  )

  assert.doesNotMatch(composerSource, /flexWrap:\s*'wrap'/)
  assert.match(composerSource, /flexWrap:\s*'nowrap'/)
  assert.match(editorSource, /'\.cm-placeholder':[\s\S]*?whiteSpace:\s*'nowrap'/)
  assert.match(homeComposerSource, /compactPlaceholder=\{homeCopy\.compactPromptPlaceholder\}/)

  // Normal 540px Home column keeps full text labels; compressed widths collapse to icon-only with hysteresis.
  assert.equal(resolveAutoCompactComposerWidth(0, false), false)
  assert.equal(resolveAutoCompactComposerWidth(540, false), false)
  assert.equal(resolveAutoCompactComposerWidth(330, false), true)
  assert.equal(resolveAutoCompactComposerWidth(500, true), true)
  assert.equal(resolveAutoCompactComposerWidth(510, true), false)
  assert.equal(resolveAutoCompactComposerWidth(510, false, true), true)
  assert.equal(resolveAutoCompactComposerWidth(540, true, true), false)
})

test('all composer popups share translucent frosted-glass surface, full-width overlays, and 332px max height', async () => {
  const { createAppTheme } = await import('../src/renderer/src/theme')
  const { COMPOSER_POPUP_MAX_HEIGHT_PX, composerPopupPaperSx } =
    await import('../src/renderer/src/components/chat/composerControlStyles')

  assert.equal(COMPOSER_POPUP_MAX_HEIGHT_PX, 332)
  const darkPaper = composerPopupPaperSx({ width: 300 })(createAppTheme('dark'))['&&'] as Record<
    string,
    unknown
  >
  const lightPaper = composerPopupPaperSx({ width: 300 })(createAppTheme('light'))['&&'] as Record<
    string,
    unknown
  >
  assert.match(String(darkPaper.backgroundColor), /0\.34\)$/)
  assert.match(String(lightPaper.backgroundColor), /0\.48\)$/)
  assert.equal(darkPaper.backdropFilter, 'blur(24px) saturate(165%)')
  assert.equal(darkPaper.borderRadius, '16px')

  const fullWidthOverlays = [
    'src/renderer/src/components/chat/InputAddMenu.tsx',
    'src/renderer/src/components/chat/InputFileReferenceMenu.tsx',
    'src/renderer/src/components/chat/InputInvocationReferenceMenu.tsx'
  ]
  for (const file of fullWidthOverlays) {
    const source = readFileSync(file, 'utf8')
    assert.match(source, /width:\s*'100%'/, `${file} must align flush with composer width`)
  }

  const popupFiles = [
    ...fullWidthOverlays,
    'src/renderer/src/components/chat/ChatComposerControls.tsx',
    'src/renderer/src/features/plan/components/SessionModeSelector.tsx',
    'src/renderer/src/features/chat/components/ContextUsageIndicator.tsx'
  ]
  for (const file of popupFiles) {
    const source = readFileSync(file, 'utf8')
    assert.match(source, /composerPopupPaperSx/, `${file} must use composerPopupPaperSx`)
    assert.doesNotMatch(source, /bgcolor:\s*'background\.paper'/)
  }

  const contextBreakdownSource = readFileSync(
    'src/renderer/src/features/chat/components/ContextUsageBreakdownPanel.tsx',
    'utf8'
  )
  assert.doesNotMatch(contextBreakdownSource, /#19191b|#101012|#f5f5f6/)

  const homePopoverSource = readFileSync(
    'src/renderer/src/features/home/components/HomeWeatherLocationPopover.tsx',
    'utf8'
  )
  assert.match(homePopoverSource, /composerPopupGlassStyles/)
  assert.doesNotMatch(homePopoverSource, /backdropFilter:/)
})
