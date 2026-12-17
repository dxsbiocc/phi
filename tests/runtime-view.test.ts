import { beforeEach, afterEach } from 'node:test'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

// Keep these legacy behavioral assertions explicit about their presentation language.
beforeEach(() => setUiLanguage('zh-CN'))
afterEach(() => setUiLanguage('en'))

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { RuntimeSidebar } from '../src/renderer/src/features/runtime/RuntimeView'
import {
  groupRuntimeStatuses,
  runtimeStatusesSnapshot
} from '../src/renderer/src/features/runtime/lib/runtimeGroups'
import type { AnalysisJupyterRuntimeStatus } from '../src/renderer/src/types'

const runtimeStatus: AnalysisJupyterRuntimeStatus = {
  server: {
    projectCwd: '/projects/research',
    state: 'ready',
    startedAt: '2026-09-10T01:00:00.000Z',
    pid: 2026,
    port: 31888,
    hasEndpoint: true,
    message:
      '[IPKernelApp] WARNING | Kernel is running over TCP without encryption. All communication is sent in plain text.'
  },
  notebooks: {
    activeSessionCount: 3,
    busySessionCount: 2,
    sessions: [
      {
        projectCwd: '/projects/research',
        notebookPath: '/projects/research/notebooks/r_analysis.ipynb',
        kernelName: 'ir',
        kernelDisplayName: 'R',
        sessionId: 'session-r',
        state: 'busy',
        message: 'Notebook kernel 正在执行',
        startedAt: '2026-09-10T01:00:00.000Z',
        updatedAt: '2026-09-10T01:03:00.000Z'
      },
      {
        projectCwd: '/projects/research',
        notebookPath: '/projects/research/notebooks/eda.ipynb',
        kernelName: 'python3',
        kernelDisplayName: 'Python 3',
        sessionId: 'session-1',
        state: 'busy',
        message: 'Notebook kernel 正在执行',
        startedAt: '2026-09-10T01:00:00.000Z',
        updatedAt: '2026-09-10T01:02:00.000Z'
      },
      {
        projectCwd: '/projects/research',
        notebookPath: '/projects/research/notebooks/idle.ipynb',
        kernelName: 'python3',
        kernelDisplayName: 'Python 3',
        sessionId: 'session-idle',
        state: 'idle',
        startedAt: '2026-09-10T01:00:00.000Z',
        updatedAt: '2026-09-10T01:01:00.000Z'
      }
    ]
  }
}

test('runtime polling detects Notebook list changes without reacting to timestamps', () => {
  const initial = runtimeStatusesSnapshot([runtimeStatus])
  const sameSessionsWithNewTime = runtimeStatusesSnapshot([
    {
      ...runtimeStatus,
      notebooks: {
        ...runtimeStatus.notebooks,
        sessions: runtimeStatus.notebooks.sessions.map((session) => ({
          ...session,
          updatedAt: '2026-09-10T02:00:00.000Z'
        }))
      }
    }
  ])
  const disconnectedNotebook = runtimeStatusesSnapshot([
    {
      ...runtimeStatus,
      notebooks: {
        ...runtimeStatus.notebooks,
        sessions: runtimeStatus.notebooks.sessions.slice(1)
      }
    }
  ])

  assert.equal(sameSessionsWithNewTime, initial)
  assert.notEqual(disconnectedNotebook, initial)
  assert.notEqual(
    runtimeStatusesSnapshot([
      {
        ...runtimeStatus,
        notebooks: {
          ...runtimeStatus.notebooks,
          sessions: runtimeStatus.notebooks.sessions.map((session, index) =>
            index === 0 ? { ...session, projectCwd: '/projects/other' } : session
          )
        }
      }
    ]),
    initial
  )
  assert.notEqual(
    runtimeStatusesSnapshot([
      {
        ...runtimeStatus,
        server: { ...runtimeStatus.server, messageCode: 'ready' }
      }
    ]),
    initial
  )
})

test('runtime status tooltip resolves stable message codes in the active interface language', () => {
  const codedStatus = {
    ...runtimeStatus,
    server: {
      ...runtimeStatus.server,
      message: 'legacy fallback',
      messageCode: 'ready'
    }
  } as AnalysisJupyterRuntimeStatus

  setUiLanguage('en')
  assert.match(renderRuntimeSidebar(codedStatus), /title="Jupyter Server is ready"/)
  setUiLanguage('zh-CN')
  assert.match(renderRuntimeSidebar(codedStatus), /title="Jupyter Server 已就绪"/)

  const legacyStatus = {
    ...codedStatus,
    server: { ...codedStatus.server, message: 'legacy fallback', messageCode: 'future_code' }
  } as unknown as AnalysisJupyterRuntimeStatus
  assert.match(renderRuntimeSidebar(legacyStatus), /title="legacy fallback"/)
})

function renderRuntimeSidebar(
  status: AnalysisJupyterRuntimeStatus | null = runtimeStatus,
  overrides: Partial<ComponentProps<typeof RuntimeSidebar>> = {}
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(RuntimeSidebar, {
        projectCwd: '/projects/research',
        runtimeStatus: status,
        onOpenNotebook: () => undefined,
        onStartJupyter: () => undefined,
        onStopJupyter: () => undefined,
        onStopNotebookKernel: () => undefined,
        onRefresh: () => undefined,
        ...overrides
      })
    )
  )
}

test('runtime sidebar shows the Jupyter Accordion before Notebook Kernels', () => {
  const markup = renderRuntimeSidebar()

  const headingIndex = markup.indexOf('>Jupyter</h2>')
  const serverIndex = markup.indexOf('>本地 · 31888</span>')
  const notebooksIndex = markup.indexOf('>Notebook</span>')
  const refreshIndex = markup.indexOf('aria-label="刷新 Jupyter 与 Notebook 状态"')
  const firstNotebookIndex = markup.indexOf('data-phi-runtime-sidebar-kernel="true"')
  assert.ok(headingIndex >= 0)
  assert.ok(serverIndex > headingIndex)
  assert.ok(notebooksIndex > serverIndex)
  assert.ok(refreshIndex > notebooksIndex && refreshIndex < firstNotebookIndex)
  assert.doesNotMatch(markup, /本地 · Jupyter/)
  assert.match(markup, /data-phi-runtime-server-badge="local"/)
  assert.match(markup, /data-phi-runtime-sidebar-server="true"/)
  assert.match(markup, /data-phi-runtime-sidebar-kernel="true"/)
  assert.match(markup, /runtime-sidebar-row-actions/)
  assert.match(markup, /data-phi-runtime-notebook-header="true"/)
  assert.match(markup, /aria-label="刷新 Jupyter 与 Notebook 状态"/)
  assert.match(markup, /aria-label="停止 Jupyter server"/)
  assert.doesNotMatch(markup, /aria-label="启动 Jupyter server"/)
  assert.match(markup, /aria-label="关闭 eda\.ipynb kernel"/)
  assert.match(markup, /data-phi-runtime-sidebar-kernel-close="true"/)
  assert.match(markup, /data-phi-runtime-sidebar-kernel-close-state="ready"/)
  assert.doesNotMatch(markup, /data-phi-runtime-sidebar-running-kernel-count/)
  assert.doesNotMatch(markup, /2 busy/)
  assert.match(markup, /data-phi-runtime-sidebar-kernel-icon="r"/)
  assert.match(markup, /data-phi-runtime-sidebar-kernel-icon="python"/)
  assert.doesNotMatch(markup, /PID 2026/)
  assert.match(markup, /本地 · 31888/)
  assert.doesNotMatch(markup, /端口 31888/)
  assert.match(markup, /r_analysis\.ipynb/)
  assert.match(markup, />research · R</)
  assert.match(markup, /eda\.ipynb/)
  assert.match(markup, /research · Python 3/)
  assert.match(markup, /idle\.ipynb/)
  assert.doesNotMatch(markup, /正在执行/)
  assert.doesNotMatch(markup, /已连接/)
  assert.doesNotMatch(markup, /Ready · Research/)
  assert.doesNotMatch(markup, /Ready · test/)
  assert.doesNotMatch(markup, /aria-label="打开 eda\.ipynb"/)
  assert.doesNotMatch(markup, /data-phi-runtime-notebook-open/)
  assert.doesNotMatch(markup, /aria-label="刷新运行时"/)
  assert.doesNotMatch(markup, /Jupyter Runtime/)
  assert.doesNotMatch(markup, />运行时</)
})

test('runtime sidebar keeps local and remote servers visible together', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/research',
      runtimeKind: 'ssh',
      serverLabel: 'gpu-login',
      state: 'ready',
      hasEndpoint: true,
      port: 40888,
      remotePort: 28888
    },
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  }
  const markup = renderRuntimeSidebar(runtimeStatus, { additionalRuntimeStatuses: [remote] })

  assert.equal((markup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 2)
  assert.match(markup, /gpu-login/)
  assert.match(markup, /gpu-login · 28888/)
  assert.doesNotMatch(markup, /gpu-login · 40888/)
  assert.doesNotMatch(markup, /PID 2026/)
  assert.match(markup, /本地/)
  assert.match(markup, /data-phi-runtime-group-kind="ssh"/)
  assert.match(markup, /data-phi-runtime-sidebar-server-cwd="\/remote\/research"/)
})

test('stopped remote Jupyter remains visible beside a running local server', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/research',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'stopped',
      hasEndpoint: false
    },
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  }
  const markup = renderRuntimeSidebar(runtimeStatus, { additionalRuntimeStatuses: [remote] })
  const gpuSection = markup.split('data-phi-runtime-sidebar-server-cwd="/remote/research"')[1] ?? ''

  assert.equal((markup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 2)
  assert.ok(markup.includes('>GPU</span>'))
  assert.doesNotMatch(markup, /端口待分配/)
  assert.doesNotMatch(gpuSection, />research</)
  assert.doesNotMatch(markup, /GPU · Jupyter/)
  assert.match(gpuSection, /aria-label="启动 Jupyter server"/)
})

test('runtime sidebar merges multiple remote projects on the same SSH host into one server', () => {
  const remote = (
    cwd: string,
    host: string,
    session?: AnalysisJupyterRuntimeStatus['notebooks']['sessions'][number]
  ): AnalysisJupyterRuntimeStatus => ({
    server: {
      projectCwd: cwd,
      runtimeKind: 'ssh',
      serverLabel: host,
      state: 'ready',
      hasEndpoint: true
    },
    notebooks: {
      activeSessionCount: session ? 1 : 0,
      busySessionCount: 0,
      sessions: session ? [session] : []
    }
  })
  const markup = renderRuntimeSidebar(runtimeStatus, {
    additionalRuntimeStatuses: [
      remote('/remote/first', 'GPU', {
        projectCwd: '/remote/first',
        notebookPath: '/remote/first/a.ipynb',
        state: 'idle'
      }),
      remote('/remote/second', 'GPU', {
        projectCwd: '/remote/second',
        notebookPath: '/remote/second/b.ipynb',
        state: 'idle'
      }),
      remote('/remote/third', 'CPU')
    ]
  })

  assert.equal((markup.match(/data-phi-runtime-group-kind="local"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-runtime-group-label="GPU"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-runtime-group-label="CPU"/g) ?? []).length, 1)
  assert.ok(
    markup.indexOf('data-phi-runtime-group-kind="local"') <
      markup.indexOf('data-phi-runtime-group-label="GPU"')
  )
  assert.ok(
    markup.indexOf('>Notebook</span>') < markup.indexOf('data-phi-runtime-group-label="CPU"')
  )
  const gpuGroup =
    markup
      .split('data-phi-runtime-group-label="GPU"')[1]
      ?.split('data-phi-runtime-group-label="CPU"')[0] ?? ''
  assert.equal((gpuGroup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 1)
  assert.match(gpuGroup, /a\.ipynb/)
  assert.match(gpuGroup, /b\.ipynb/)
  assert.equal((markup.match(/data-phi-runtime-service-divider="true"/g) ?? []).length, 2)
  assert.match(markup, /data-phi-runtime-server-badge="local"/)
  assert.equal((markup.match(/data-phi-runtime-server-badge="ssh"/g) ?? []).length, 2)
  assert.equal((markup.match(/data-phi-runtime-server-badge="ssh"[^>]*><svg /g) ?? []).length, 2)
  assert.doesNotMatch(markup, />GP<\/span>/)
  assert.doesNotMatch(markup, />CP<\/span>/)
})

test('shared SSH server marks only notebooks in the current project as directly closeable', () => {
  const sharedGpu: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/first',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'ready',
      hasEndpoint: true,
      remotePort: 28888
    },
    notebooks: {
      activeSessionCount: 2,
      busySessionCount: 0,
      sessions: [
        {
          projectCwd: '/remote/first',
          notebookPath: '/remote/first/a.ipynb',
          kernelName: 'python3',
          state: 'idle'
        },
        {
          projectCwd: '/remote/second',
          notebookPath: '/remote/second/b.ipynb',
          kernelName: 'python3',
          state: 'idle'
        }
      ]
    }
  }
  const markup = renderRuntimeSidebar(sharedGpu, {
    projectCwd: '/local/anchor-second',
    currentRuntimeKind: 'ssh',
    currentServerLabel: 'GPU',
    currentCanonicalCwd: '/remote/second',
    additionalRuntimeStatuses: [sharedGpu]
  })

  assert.equal((markup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 1)
  assert.match(markup, /a\.ipynb/)
  assert.match(markup, /first · python3 · 切换到此项目后打开/)
  assert.match(markup, /b\.ipynb/)
  assert.match(markup, /second · python3/)
  assert.equal((markup.match(/data-phi-runtime-sidebar-kernel-close="true"/g) ?? []).length, 1)
  assert.match(markup, /aria-label="关闭 b\.ipynb kernel"/)
  assert.doesNotMatch(markup, /aria-label="关闭 a\.ipynb kernel"/)
})

test('each Jupyter service expands its notebooks from an Accordion header', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/project',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'ready',
      hasEndpoint: true
    },
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  }
  const markup = renderRuntimeSidebar(runtimeStatus, {
    additionalRuntimeStatuses: [remote],
    onOpenStartLog: () => undefined,
    startLogCwds: ['/remote/project']
  })

  assert.equal((markup.match(/data-phi-runtime-accordion="true"/g) ?? []).length, 2)
  assert.match(markup, />Jupyter<\/h2>/)
  assert.match(markup, />本地 · 31888<\/span>/)
  assert.match(markup, />GPU<\/span>/)
  assert.doesNotMatch(markup, /端口待分配/)
  assert.equal((markup.match(/data-phi-runtime-service-divider="true"/g) ?? []).length, 1)
  assert.equal((markup.match(/aria-expanded="true"/g) ?? []).length, 2)
  assert.ok(markup.indexOf('>GPU</span>') < markup.indexOf('data-phi-runtime-start-log'))
})

test('Jupyter Accordion keeps a borderless fixed header aligned within the service divider', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/runtime/RuntimeView.tsx'),
    'utf8'
  )
  assert.match(source, /border: '0 !important'/)
  assert.match(source, /m: '0 !important'/)
  assert.match(source, /'&\.Mui-expanded': \{ m: '0 !important' \}/)
  assert.match(source, /height: 64/)
  assert.match(source, /'&\.Mui-expanded': \{ minHeight: 64 \}/)
  assert.match(source, /width: 'calc\(100% - 12px\)'/)
  assert.match(source, /mx: 0\.75,\s*px: 0\.75/)
  assert.match(source, /right: 34/)
  assert.doesNotMatch(source, /scrollbarGutter/)
})

test('the local runtime group follows the selected interface language', () => {
  setUiLanguage('en')
  const markup = renderRuntimeSidebar()
  assert.match(markup, /data-phi-runtime-group-label="Local"/)
})

test('the active remote notebook kernel stays inside its server group', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/project',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'ready',
      hasEndpoint: true
    },
    notebooks: {
      activeSessionCount: 1,
      busySessionCount: 0,
      sessions: [
        {
          projectCwd: '/remote/project',
          notebookPath: '/remote/project/notebooks/remote.ipynb',
          state: 'idle'
        }
      ]
    }
  }
  const markup = renderRuntimeSidebar(remote, {
    projectCwd: '/local/remote-anchor',
    currentRuntimeKind: 'ssh',
    currentServerLabel: 'GPU',
    additionalRuntimeStatuses: [runtimeStatus, remote]
  })

  assert.equal((markup.match(/data-phi-runtime-group-label="GPU"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 2)
  assert.ok(
    markup.indexOf('data-phi-runtime-group-kind="local"') <
      markup.indexOf('data-phi-runtime-group-label="GPU"')
  )
  const gpuGroup = markup.split('data-phi-runtime-group-label="GPU"')[1] ?? ''
  assert.match(gpuGroup, />Notebook<\/span>/)
  assert.match(gpuGroup, /remote\.ipynb/)
})

test('local and remote notebook kernels stay visible when switching the active notebook', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/project',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'ready',
      hasEndpoint: true
    },
    notebooks: {
      activeSessionCount: 1,
      busySessionCount: 0,
      sessions: [
        {
          projectCwd: '/remote/project',
          notebookPath: '/remote/project/notebooks/quicksort.ipynb',
          kernelName: 'python3',
          state: 'idle'
        }
      ]
    }
  }
  const localActive = renderRuntimeSidebar(runtimeStatus, {
    additionalRuntimeStatuses: [remote]
  })
  const remoteActive = renderRuntimeSidebar(remote, {
    projectCwd: '/remote/project-anchor',
    currentRuntimeKind: 'ssh',
    currentServerLabel: 'GPU',
    additionalRuntimeStatuses: [runtimeStatus]
  })

  for (const markup of [localActive, remoteActive]) {
    assert.equal((markup.match(/data-phi-runtime-sidebar-kernel="true"/g) ?? []).length, 4)
    assert.match(markup, /r_analysis\.ipynb/)
    assert.match(markup, /quicksort\.ipynb/)
    assert.ok(
      markup.indexOf('data-phi-runtime-group-label="GPU"') < markup.indexOf('quicksort.ipynb')
    )
    assert.match(markup, /切换到此项目后打开/)
  }
  assert.equal((localActive.match(/data-phi-runtime-sidebar-kernel-close="true"/g) ?? []).length, 3)
  assert.equal(
    (remoteActive.match(/data-phi-runtime-sidebar-kernel-close="true"/g) ?? []).length,
    1
  )
})

test('a remote project loading its status reuses the matching server already in the inventory', () => {
  const remote: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/remote/project',
      runtimeKind: 'ssh',
      serverLabel: 'GPU',
      state: 'ready',
      hasEndpoint: true
    },
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  }
  const markup = renderRuntimeSidebar(null, {
    projectCwd: '/local/remote-anchor',
    currentRuntimeKind: 'ssh',
    currentServerLabel: 'GPU',
    currentCanonicalCwd: '/remote/project',
    additionalRuntimeStatuses: [remote]
  })

  assert.equal((markup.match(/data-phi-runtime-sidebar-server="true"/g) ?? []).length, 1)
  assert.equal((markup.match(/data-phi-runtime-group-label="GPU"/g) ?? []).length, 1)
  assert.doesNotMatch(markup, /无服务地址/)

  const stale = renderRuntimeSidebar(
    {
      ...remote,
      server: { ...remote.server, state: 'preparing_environment', hasEndpoint: false }
    },
    {
      projectCwd: '/local/remote-anchor',
      currentCanonicalCwd: '/remote/project',
      additionalRuntimeStatuses: [{ ...remote, server: { ...remote.server, remotePort: 65397 } }]
    }
  )
  assert.match(stale, /GPU · 65397/)
  assert.doesNotMatch(stale, /端口待分配/)
})

test('remote runtime keeps disconnected guidance in a tooltip without expanded status text', () => {
  const markup = renderRuntimeSidebar({
    ...runtimeStatus,
    server: {
      projectCwd: '/canonical/project',
      runtimeKind: 'ssh',
      serverLabel: 'cluster-login',
      state: 'disconnected',
      hasEndpoint: false,
      message: '连接已断开；重新连接后 kernel 将重启，内存状态会丢失。'
    }
  })

  assert.ok(markup.includes('>cluster-login</span>'))
  assert.doesNotMatch(markup, /端口待分配/)
  assert.match(markup, /title="连接已断开；重新连接后 kernel 将重启，内存状态会丢失。"/)
  assert.doesNotMatch(markup, /登录节点/)
  assert.doesNotMatch(markup, /PID 2026|Port 31888/)
  assert.match(markup, /aria-label="启动 Jupyter server"/)
})

test('remote environment preparation keeps the stop action available for cancellation', () => {
  const markup = renderRuntimeSidebar(
    {
      ...runtimeStatus,
      server: {
        projectCwd: '/canonical/project',
        runtimeKind: 'ssh',
        serverLabel: 'cluster-login',
        state: 'preparing_environment',
        hasEndpoint: false,
        message: '正在准备；可停止以取消。'
      }
    },
    { isLoading: true }
  )

  assert.match(markup, /aria-label="停止 Jupyter server"/)
  assert.doesNotMatch(markup, /aria-label="停止 Jupyter server"[^>]*disabled/)
})

test('unconfirmed remote cleanup offers both retry and explicit local abandon actions', () => {
  const markup = renderRuntimeSidebar({
    ...runtimeStatus,
    server: {
      projectCwd: '/canonical/project',
      runtimeKind: 'ssh',
      serverLabel: 'cluster-login',
      state: 'error',
      hasEndpoint: false,
      cleanupUnconfirmed: true,
      canAbandonCleanup: true,
      message: '服务器暂时连不上，无法确认旧 Jupyter 已退出；网络恢复后再试。'
    }
  })

  assert.match(markup, /网络恢复后再试/)
  assert.match(markup, /aria-label="启动 Jupyter server"/)
  assert.match(markup, /aria-label="放弃未确认的远程 Jupyter 本地状态"/)
})

test('runtime sidebar swaps server start and stop actions in one slot', () => {
  const stoppedMarkup = renderRuntimeSidebar({
    ...runtimeStatus,
    server: {
      projectCwd: runtimeStatus.server.projectCwd,
      state: 'stopped',
      hasEndpoint: false
    }
  })

  assert.match(stoppedMarkup, /aria-label="启动 Jupyter server"/)
  assert.doesNotMatch(stoppedMarkup, /aria-label="停止 Jupyter server"/)
})

test('runtime sidebar action styling uses GoSync and no hover button borders', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/runtime/RuntimeView.tsx'),
    'utf8'
  )

  assert.match(source, /import \{ GoSync \} from 'react-icons\/go'/)
  assert.match(source, /const RefreshIcon = GoSync/)
  assert.doesNotMatch(source, /borderColor/)
  assert.doesNotMatch(source, /border:\s*1/)
  assert.match(source, /alignSelf:\s*'center'/)
  assert.match(source, /visibility:\s*'visible'/)
  assert.doesNotMatch(source, /aria-label="刷新运行时"/)
  assert.doesNotMatch(source, /正在执行/)
})

test('runtime sidebar disables only the kernel currently being closed', () => {
  const markup = renderRuntimeSidebar(runtimeStatus, {
    closingNotebookPath: '/projects/research/notebooks/eda.ipynb'
  })

  assert.match(markup, /data-phi-runtime-sidebar-kernel-close-state="closing"/)
  assert.match(markup, /disabled/)
})

test('runtime sidebar renders the empty Notebook list inline', () => {
  const markup = renderRuntimeSidebar({
    ...runtimeStatus,
    notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
  })

  assert.match(markup, />本地 · 31888<\/span>/)
  assert.doesNotMatch(markup, />research</)
  assert.match(markup, />Notebook<\/span>/)
  assert.match(markup, /data-phi-runtime-sidebar-empty-kernels="true"/)
  assert.match(markup, /当前项目没有已连接的 Notebook/)
  assert.doesNotMatch(markup, /Nextflow/)
  assert.doesNotMatch(markup, /Slurm/)
})

test('a remote Jupyter card links to its startup log and keeps the full message reachable', () => {
  const message = '远程 Jupyter 在 3 次尝试后仍未就绪：远程 Jupyter 进程提前退出，详见日志'
  const props = {
    projectCwd: '/srv/project',
    runtimeStatus: {
      server: {
        projectCwd: '/srv/project',
        runtimeKind: 'ssh',
        serverLabel: 'GPU',
        state: 'error',
        hasEndpoint: false,
        message
      },
      notebooks: { activeSessionCount: 0, busySessionCount: 0, sessions: [] }
    } as unknown as AnalysisJupyterRuntimeStatus,
    onRefresh: () => undefined,
    onStartJupyter: () => undefined,
    onStopJupyter: () => undefined,
    onStopNotebookKernel: () => undefined
  }
  const render = (extra: Partial<ComponentProps<typeof RuntimeSidebar>>): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(RuntimeSidebar, { ...props, ...extra })
      )
    )
  const markup = render({
    onOpenStartLog: () => undefined,
    startLogCwds: ['/srv/project']
  })
  assert.match(markup, /data-phi-runtime-start-log/)
  assert.match(markup, /查看启动日志/)
  assert.match(markup, /data-phi-runtime-group-label="GPU"/)
  assert.match(markup, new RegExp(`title="${message}"`))
  assert.doesNotMatch(render({ onOpenStartLog: () => undefined }), /查看启动日志/)
  assert.doesNotMatch(render({}), /查看启动日志/)
})

test('groupRuntimeStatuses merges sessions from current runtimeStatus and matchedAdditional', () => {
  const currentStatus: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/srv/proj-a',
      runtimeKind: 'ssh',
      serverLabel: 'da-9-7',
      state: 'ready',
      hasEndpoint: true,
      remotePort: 8899
    },
    notebooks: {
      activeSessionCount: 1,
      busySessionCount: 0,
      sessions: [
        {
          projectCwd: '/srv/proj-a',
          notebookPath: '/srv/proj-a/a.ipynb',
          sessionId: 'sess-a',
          kernelName: 'python3',
          kernelDisplayName: 'Python 3',
          state: 'idle'
        }
      ]
    }
  }
  const additionalStatus: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/srv/proj-b',
      runtimeKind: 'ssh',
      serverLabel: 'da-9-7',
      state: 'ready',
      hasEndpoint: true,
      remotePort: 8899
    },
    notebooks: {
      activeSessionCount: 1,
      busySessionCount: 1,
      sessions: [
        {
          projectCwd: '/srv/proj-b',
          notebookPath: '/srv/proj-b/b.ipynb',
          sessionId: 'sess-b',
          kernelName: 'python3',
          kernelDisplayName: 'Python 3',
          state: 'busy'
        }
      ]
    }
  }
  const groups = groupRuntimeStatuses({
    projectCwd: 'remote://da-9-7/srv/proj-a',
    runtimeStatus: currentStatus,
    currentRuntimeKind: 'ssh',
    currentServerLabel: 'da-9-7',
    currentCanonicalCwd: '/srv/proj-a',
    additionalRuntimeStatuses: [additionalStatus],
    localLabel: 'Local',
    remoteFallbackLabel: 'SSH'
  })
  assert.equal(groups.length, 1)
  assert.equal(groups[0]?.entries.length, 1)
  const mergedSessions = groups[0]?.entries[0]?.runtimeStatus?.notebooks.sessions ?? []
  assert.deepEqual(mergedSessions.map((session) => session.notebookPath).sort(), [
    '/srv/proj-a/a.ipynb',
    '/srv/proj-b/b.ipynb'
  ])
  assert.equal(groups[0]?.entries[0]?.runtimeStatus?.notebooks.busySessionCount, 1)
})
