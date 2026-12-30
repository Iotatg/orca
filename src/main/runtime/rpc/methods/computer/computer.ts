import {
  callComputerSidecarAction,
  callComputerSidecarCapabilities,
  callComputerSidecarLaunchApp,
  callComputerSidecarListApps,
  callComputerSidecarListWindows,
  callComputerSidecarSnapshot
} from '../../../../computer/sidecar-transport/sidecar-client'
import { assertTeamAllowsComputerUse } from '../../../../computer/computer-team-policy'
import { ActionScheduler } from '../../../../../shared/speed/scheduler'
import { runPolicyPrecheck } from '../../../../../shared/speed/safety'
import { defineMethod } from '../../core'
import {
  Click,
  ComputerObserveTarget,
  ComputerPermissions,
  Drag,
  Hotkey,
  LaunchApp,
  ListApps,
  ListWindows,
  PasteText,
  PerformSecondaryAction,
  PressKey,
  Scroll,
  SetValue,
  TypeText
} from '../../../../../shared/rpc-contract/computer/computer-schemas-params'
import {
  ComputerCapabilitiesParams,
  ComputerPermissionsStatusParams
} from '../../../../../shared/rpc-contract/computer/computer-params'

const computerScheduler = new ActionScheduler(4)
const computerSnapshotCache = new Map<string, { value: unknown; expiresAt: number }>()
const COMPUTER_SNAPSHOT_TTL_MS = 250

export function computerSpeedEnabled(): boolean {
  return process.env.ORCA_SPEED_STREAMING === '1'
}

export function computerSnapshotKey(params: unknown): string {
  return JSON.stringify(params ?? null)
}

export function clearComputerSnapshotCache(): void {
  computerSnapshotCache.clear()
}

export async function runComputerSnapshot<T>(params: unknown, call: () => Promise<T>): Promise<T> {
  if (!computerSpeedEnabled()) {
    return call()
  }
  assertTeamAllowsComputerUse()
  const policy = await runPolicyPrecheck('read:computerSnapshot')
  if (!policy.allowed) {
    throw new Error(policy.reason ?? 'Snapshot denied by policy')
  }
  const key = computerSnapshotKey(params)
  const cached = computerSnapshotCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value as T
  }
  return computerScheduler.schedule({
    id: `snapshot:${key}`,
    run: async () => {
      const value = await call()
      computerSnapshotCache.set(key, { value, expiresAt: Date.now() + COMPUTER_SNAPSHOT_TTL_MS })
      return value
    }
  })
}

export async function runComputerAction<T>(action: string, call: () => Promise<T>): Promise<T> {
  if (!computerSpeedEnabled()) {
    return call()
  }
  assertTeamAllowsComputerUse()
  const policy = await runPolicyPrecheck(action)
  if (!policy.allowed) {
    throw new Error(policy.reason ?? `Action ${action} denied by policy`)
  }
  clearComputerSnapshotCache()
  return computerScheduler.schedule({
    id: action,
    exclusive: true,
    run: async () => {
      try {
        return await call()
      } finally {
        clearComputerSnapshotCache()
      }
    }
  })
}

export const COMPUTER_METHODS = [
  defineMethod({
    name: 'computer.capabilities',
    permission: 'workspace',
    share: 'not-shared',
    params: ComputerCapabilitiesParams,
    handler: async () => {
      return await callComputerSidecarCapabilities()
    }
  }),
  defineMethod({
    name: 'computer.listApps',
    permission: 'desktop-control',
    share: 'not-shared',
    params: ListApps,
    handler: async () => {
      return await callComputerSidecarListApps()
    }
  }),
  defineMethod({
    name: 'computer.permissions',
    permission: 'desktop-control',
    share: 'not-shared',
    params: ComputerPermissions,
    handler: async (params) => {
      assertTeamAllowsComputerUse()
      const { openComputerUsePermissions } =
        await import('../../../../computer/macos-permissions/macos-computer-use-permissions')
      return openComputerUsePermissions(params.id, { skipGranted: params.skipGranted === true })
    }
  }),
  defineMethod({
    name: 'computer.permissionsStatus',
    permission: 'workspace',
    share: 'not-shared',
    params: ComputerPermissionsStatusParams,
    handler: async () => {
      const { computerUsePermissionStatusGate } =
        await import('../../../../computer/macos-permissions/macos-computer-use-permission-status-gate')
      return computerUsePermissionStatusGate.read()
    }
  }),
  defineMethod({
    name: 'computer.launchApp',
    permission: 'desktop-control',
    share: 'not-shared',
    params: LaunchApp,
    handler: async (params) => {
      return await callComputerSidecarLaunchApp(params)
    }
  }),
  defineMethod({
    name: 'computer.listWindows',
    permission: 'desktop-control',
    share: 'not-shared',
    params: ListWindows,
    handler: async (params) => {
      return await callComputerSidecarListWindows(params)
    }
  }),
  defineMethod({
    name: 'computer.getAppState',
    permission: 'desktop-control',
    share: 'not-shared',
    params: ComputerObserveTarget,
    handler: async (params) => {
      return await runComputerSnapshot(params, () => callComputerSidecarSnapshot(params))
    }
  }),
  defineMethod({
    name: 'computer.click',
    permission: 'desktop-control',
    share: 'not-shared',
    params: Click,
    handler: async (params) => {
      return await runComputerAction('click', () => callComputerSidecarAction('click', params))
    }
  }),
  defineMethod({
    name: 'computer.performSecondaryAction',
    permission: 'desktop-control',
    share: 'not-shared',
    params: PerformSecondaryAction,
    handler: async (params) => {
      return await runComputerAction('performSecondaryAction', () =>
        callComputerSidecarAction('performSecondaryAction', params)
      )
    }
  }),
  defineMethod({
    name: 'computer.scroll',
    permission: 'desktop-control',
    share: 'not-shared',
    params: Scroll,
    handler: async (params) => {
      return await runComputerAction('scroll', () => callComputerSidecarAction('scroll', params))
    }
  }),
  defineMethod({
    name: 'computer.drag',
    permission: 'desktop-control',
    share: 'not-shared',
    params: Drag,
    handler: async (params) => {
      return await runComputerAction('drag', () => callComputerSidecarAction('drag', params))
    }
  }),
  defineMethod({
    name: 'computer.typeText',
    permission: 'desktop-control',
    share: 'not-shared',
    params: TypeText,
    handler: async (params) => {
      return await runComputerAction('typeText', () =>
        callComputerSidecarAction('typeText', params)
      )
    }
  }),
  defineMethod({
    name: 'computer.pressKey',
    permission: 'desktop-control',
    share: 'not-shared',
    params: PressKey,
    handler: async (params) => {
      return await runComputerAction('pressKey', () =>
        callComputerSidecarAction('pressKey', params)
      )
    }
  }),
  defineMethod({
    name: 'computer.hotkey',
    permission: 'desktop-control',
    share: 'not-shared',
    params: Hotkey,
    handler: async (params) => {
      return await runComputerAction('hotkey', () => callComputerSidecarAction('hotkey', params))
    }
  }),
  defineMethod({
    name: 'computer.pasteText',
    permission: 'desktop-control',
    share: 'not-shared',
    params: PasteText,
    handler: async (params) => {
      return await runComputerAction('pasteText', () =>
        callComputerSidecarAction('pasteText', params)
      )
    }
  }),
  defineMethod({
    name: 'computer.setValue',
    permission: 'desktop-control',
    share: 'not-shared',
    params: SetValue,
    handler: async (params) => {
      return await runComputerAction('setValue', () =>
        callComputerSidecarAction('setValue', params)
      )
    }
  })
]
