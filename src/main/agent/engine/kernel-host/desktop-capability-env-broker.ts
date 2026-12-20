import { randomUUID } from 'node:crypto'

import type {
  KernelHostCapabilityName,
  KernelHostCapabilityResult
} from '../../../../shared/kernel-protocol'
import {
  projectInstallResultForKernel,
  type RemoteSessionSyncSummary
} from '../../packages/capability-install-receipt'
import type { HostServiceRegistry } from '../host-service-registry'
import type { PhiHostRequestContext } from '../types'
import {
  KernelClientError,
  type KernelHostRequestContext,
  type KernelProtocolClient
} from '../kernel-client'
import type {
  KernelDesktopServiceBinding,
  KernelDesktopServicesBrokerOptions
} from './desktop-services-broker'

export const DESKTOP_CAPABILITY_ENV_SKILL_HOST_CAPABILITIES = [
  'capabilities.search',
  'capabilities.install',
  'capabilities.findSkills',
  'capabilities.cancel',
  'resources.search',
  'resources.configure',
  'environments.bindSession',
  'environments.diagnose',
  'environments.storageConfigure',
  'environments.build',
  'environments.setupWsl',
  'environments.request',
  'environments.cancel',
  'skills.scriptTools',
  'skills.run',
  'skills.scriptTool',
  'skills.cancel'
] as const satisfies readonly KernelHostCapabilityName[]

type Unregister = () => void

export interface BrokerServiceContext {
  binding: KernelDesktopServiceBinding
  host: KernelHostRequestContext
  legacy: PhiHostRequestContext
}

export type ResolveBrokerServiceContext = (
  options: KernelDesktopServicesBrokerOptions,
  context: KernelHostRequestContext,
  toolCallId?: string
) => Promise<BrokerServiceContext>

function unavailable(reason: string, message: string): KernelClientError {
  return new KernelClientError({ code: 'CAPABILITY_UNAVAILABLE', message, detail: { reason } })
}

function assertKernelIdentity(value: unknown, expected: string, field: string): void {
  if (value !== expected) {
    throw unavailable('session_binding_mismatch', `Desktop service ${field} binding changed.`)
  }
}

function assertNoForgedRemoteIdentity(params: {
  remoteSessionId?: string
  projectId?: string
}): void {
  if (params.remoteSessionId !== undefined || params.projectId !== undefined) {
    throw unavailable(
      'untrusted_remote_project_identity',
      'Kernel requests cannot select a desktop remote project.'
    )
  }
}

function remoteIdentityFields(
  binding: KernelDesktopServiceBinding
): { remoteSessionId: string; projectId: string } | Record<string, never> {
  return binding.remoteProject
    ? {
        remoteSessionId: binding.remoteProject.sessionId,
        projectId: binding.remoteProject.projectId
      }
    : {}
}

async function withAbortCancel<T>(
  signal: AbortSignal,
  cancel: () => Promise<unknown>,
  operation: () => Promise<T>
): Promise<T> {
  const onAbort = (): void => {
    void cancel().catch(() => undefined)
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await operation()
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function invokeCancelOnAbort(
  services: HostServiceRegistry,
  method: string,
  params: Record<string, unknown>,
  legacy: PhiHostRequestContext
): () => Promise<unknown> {
  return () => services.invoke(method, params, { ...legacy, signal: undefined })
}

function registerCapabilityServices(
  client: KernelProtocolClient,
  options: KernelDesktopServicesBrokerOptions,
  serviceContext: ResolveBrokerServiceContext
): Unregister[] {
  const forward = <
    Name extends 'capabilities.search' | 'capabilities.install' | 'capabilities.findSkills'
  >(
    method: Name
  ): Unregister =>
    client.registerHostCapability(method, async (params, context) => {
      const scope = await serviceContext(options, context, params.toolCallId)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'capability')
      const trusted = { ...params, runtimeSessionId: scope.binding.runtimeSessionId }
      const cancelIdentity = {
        runtimeSessionId: scope.binding.runtimeSessionId,
        toolCallId: params.toolCallId,
        requestId: params.requestId
      }
      const result = (await withAbortCancel(
        context.signal,
        invokeCancelOnAbort(options.services, 'capabilities.cancel', cancelIdentity, scope.legacy),
        () => options.services.invoke(method, trusted, scope.legacy)
      )) as KernelHostCapabilityResult<Name>
      if (method === 'capabilities.install' && result && typeof result === 'object') {
        const record = result as Record<string, unknown>
        const shouldReconcile =
          record.ok === true &&
          (record.installed === true ||
            (scope.binding.executionHost === 'ssh' && record.status === 'already_ready'))
        let sync: RemoteSessionSyncSummary | undefined
        if (shouldReconcile && options.onCapabilitiesInstalled) {
          const outcome = await options.onCapabilitiesInstalled(
            scope.binding,
            result as KernelHostCapabilityResult<'capabilities.install'>,
            context.signal
          )
          if (
            outcome &&
            typeof outcome === 'object' &&
            Array.isArray((outcome as Partial<RemoteSessionSyncSummary>).enabledSkillNames)
          ) {
            sync = outcome
          }
        }
        if (record.ok === true) {
          return projectInstallResultForKernel(record, {
            agentDir: scope.binding.agentDir,
            executionHost: scope.binding.executionHost,
            ...(sync ? { sync } : {})
          }) as KernelHostCapabilityResult<Name>
        }
      }
      return result
    })

  return [
    forward('capabilities.search'),
    forward('capabilities.install'),
    forward('capabilities.findSkills'),
    client.registerHostCapability('capabilities.cancel', async (params, context) => {
      const scope = await serviceContext(options, context, params.toolCallId)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'capability')
      return options.services.invoke(
        'capabilities.cancel',
        { ...params, runtimeSessionId: scope.binding.runtimeSessionId },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'capabilities.cancel'>>
    })
  ]
}

function registerEnvironmentServices(
  client: KernelProtocolClient,
  options: KernelDesktopServicesBrokerOptions,
  serviceContext: ResolveBrokerServiceContext
): Unregister[] {
  return [
    client.registerHostCapability('environments.bindSession', async (params, context) => {
      context.signal.throwIfAborted()
      const scope = await serviceContext(options, context)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'environment cwd')
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'environments.bindSession',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          cwd: scope.binding.cwd,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'environments.bindSession'>>
    }),
    client.registerHostCapability('environments.diagnose', async (params, context) => {
      const scope = await serviceContext(options, context)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'environment cwd')
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'environments.diagnose',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          cwd: scope.binding.cwd,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'environments.diagnose'>>
    }),
    client.registerHostCapability('environments.storageConfigure', async (params, context) => {
      const scope = await serviceContext(options, context)
      if (params.runtimeSessionId) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      }
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'environments.storageConfigure',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'environments.storageConfigure'>>
    }),
    client.registerHostCapability('environments.build', async (params, context) => {
      const scope = await serviceContext(options, context)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'environment cwd')
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'environments.build',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          cwd: scope.binding.cwd,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'environments.build'>>
    }),
    client.registerHostCapability('environments.setupWsl', async (params, context) => {
      const scope = await serviceContext(options, context, context.runId ?? randomUUID())
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'environments.setupWsl',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'environments.setupWsl'>>
    }),
    client.registerHostCapability('environments.request', async (params, context) => {
      const scope = await serviceContext(options, context)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'environment cwd')
      assertNoForgedRemoteIdentity(params)
      const requestId = params.requestId ?? (scope.binding.remoteProject ? randomUUID() : undefined)
      const trusted = {
        ...params,
        runtimeSessionId: scope.binding.runtimeSessionId,
        cwd: scope.binding.cwd,
        ...(requestId ? { requestId } : {}),
        ...remoteIdentityFields(scope.binding)
      }
      if (!requestId) {
        return options.services.invoke('environments.request', trusted, scope.legacy) as Promise<
          KernelHostCapabilityResult<'environments.request'>
        >
      }
      const cancelParams = {
        requestId,
        runtimeSessionId: scope.binding.runtimeSessionId,
        ...remoteIdentityFields(scope.binding)
      }
      return withAbortCancel(
        context.signal,
        invokeCancelOnAbort(options.services, 'environments.cancel', cancelParams, scope.legacy),
        () =>
          options.services.invoke('environments.request', trusted, scope.legacy) as Promise<
            KernelHostCapabilityResult<'environments.request'>
          >
      )
    }),
    client.registerHostCapability('environments.cancel', async (params, context) => {
      const scope = await serviceContext(options, context)
      if (params.runtimeSessionId !== undefined) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'environment')
      }
      assertNoForgedRemoteIdentity(params)
      await options.services.invoke(
        'environments.cancel',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      )
      return null
    })
  ]
}

function registerSkillServices(
  client: KernelProtocolClient,
  options: KernelDesktopServicesBrokerOptions,
  serviceContext: ResolveBrokerServiceContext
): Unregister[] {
  return [
    client.registerHostCapability('skills.scriptTools', async (params, context) => {
      const scope = await serviceContext(options, context)
      if (params.runtimeSessionId !== undefined) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'skill')
      }
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'skill cwd')
      assertNoForgedRemoteIdentity(params)
      return options.services.invoke(
        'skills.scriptTools',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          cwd: scope.binding.cwd,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<'skills.scriptTools'>>
    }),
    client.registerHostCapability('skills.run', async (params, context) => {
      const scope = await serviceContext(options, context)
      if (params.runtimeSessionId !== undefined) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'skill')
      }
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'skill cwd')
      assertNoForgedRemoteIdentity(params)
      const trusted = {
        ...params,
        runtimeSessionId: scope.binding.runtimeSessionId,
        cwd: scope.binding.cwd,
        ...remoteIdentityFields(scope.binding)
      }
      const cancelParams = {
        requestId: params.requestId,
        runtimeSessionId: scope.binding.runtimeSessionId,
        ...remoteIdentityFields(scope.binding)
      }
      const invokeRun = (): Promise<KernelHostCapabilityResult<'skills.run'>> =>
        withAbortCancel(
          context.signal,
          invokeCancelOnAbort(options.services, 'skills.cancel', cancelParams, scope.legacy),
          () =>
            options.services.invoke('skills.run', trusted, scope.legacy) as Promise<
              KernelHostCapabilityResult<'skills.run'>
            >
        )
      if (!options.hostRequestLedger) return invokeRun()
      return options.hostRequestLedger.execute({
        sessionId: context.sessionId,
        capability: 'skills.run',
        requestId: params.requestId,
        frameId: context.frameId,
        signal: context.signal,
        execute: invokeRun,
        classifyResult: (result) =>
          'terminated' in result && result.terminated === 'aborted'
            ? 'settled_unconfirmed'
            : 'settled_ok'
      })
    }),
    client.registerHostCapability('skills.scriptTool', async (params, context) => {
      const scope = await serviceContext(options, context, params.toolCallId)
      if (params.runtimeSessionId !== undefined) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'skill')
      }
      assertKernelIdentity(params.cwd, scope.binding.cwd, 'skill cwd')
      assertNoForgedRemoteIdentity(params)
      const trusted = {
        ...params,
        runtimeSessionId: scope.binding.runtimeSessionId,
        cwd: scope.binding.cwd,
        ...remoteIdentityFields(scope.binding)
      }
      const cancelParams = {
        requestId: params.requestId,
        runtimeSessionId: scope.binding.runtimeSessionId,
        ...remoteIdentityFields(scope.binding)
      }
      const invokeScriptTool = (): Promise<KernelHostCapabilityResult<'skills.scriptTool'>> =>
        withAbortCancel(
          context.signal,
          invokeCancelOnAbort(options.services, 'skills.cancel', cancelParams, scope.legacy),
          () =>
            options.services.invoke('skills.scriptTool', trusted, scope.legacy) as Promise<
              KernelHostCapabilityResult<'skills.scriptTool'>
            >
        )
      if (!options.hostRequestLedger) return invokeScriptTool()
      return options.hostRequestLedger.execute({
        sessionId: context.sessionId,
        capability: 'skills.scriptTool',
        requestId: params.requestId,
        frameId: context.frameId,
        signal: context.signal,
        execute: invokeScriptTool,
        classifyResult: (result) =>
          result.ok === false && result.error === 'aborted' ? 'settled_unconfirmed' : 'settled_ok'
      })
    }),
    client.registerHostCapability('skills.cancel', async (params, context) => {
      const scope = await serviceContext(options, context)
      if (params.runtimeSessionId !== undefined) {
        assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'skill')
      }
      assertNoForgedRemoteIdentity(params)
      await options.services.invoke(
        'skills.cancel',
        {
          ...params,
          runtimeSessionId: scope.binding.runtimeSessionId,
          ...remoteIdentityFields(scope.binding)
        },
        scope.legacy
      )
      return null
    })
  ]
}

function registerResourceServices(
  client: KernelProtocolClient,
  options: KernelDesktopServicesBrokerOptions,
  serviceContext: ResolveBrokerServiceContext
): Unregister[] {
  const forward = <Name extends 'resources.search' | 'resources.configure'>(
    method: Name
  ): Unregister =>
    client.registerHostCapability(method, async (params, context) => {
      const scope = await serviceContext(options, context)
      assertKernelIdentity(params.runtimeSessionId, scope.binding.kernelSessionId, 'resource')
      return options.services.invoke(
        method,
        { ...params, runtimeSessionId: scope.binding.runtimeSessionId },
        scope.legacy
      ) as Promise<KernelHostCapabilityResult<Name>>
    })

  return [forward('resources.search'), forward('resources.configure')]
}

export function registerCapabilityEnvironmentAndSkillServices(
  client: KernelProtocolClient,
  options: KernelDesktopServicesBrokerOptions,
  serviceContext: ResolveBrokerServiceContext
): Unregister[] {
  return [
    ...registerCapabilityServices(client, options, serviceContext),
    ...registerResourceServices(client, options, serviceContext),
    ...registerEnvironmentServices(client, options, serviceContext),
    ...registerSkillServices(client, options, serviceContext)
  ]
}
