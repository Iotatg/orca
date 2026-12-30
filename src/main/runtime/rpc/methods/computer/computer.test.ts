import { afterEach, describe, expect, it, vi } from 'vitest'

const precheck = vi.fn(async (..._args: unknown[]) => ({ allowed: true }))
vi.mock('../../../../../shared/speed/safety', () => ({
  runPolicyPrecheck: (...args: unknown[]) => precheck(...(args as [string]))
}))

import { clearComputerSnapshotCache, runComputerAction, runComputerSnapshot } from './computer'
import { assertTeamAllowsComputerUse } from '../../../../computer/computer-team-policy'
vi.mock('../../../../computer/computer-team-policy', () => ({
  assertTeamAllowsComputerUse: vi.fn()
}))

describe('computer boundary speed flag', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    precheck.mockReset()
    vi.mocked(assertTeamAllowsComputerUse).mockReset()
    precheck.mockImplementation(async () => ({ allowed: true }))
  })

  it('flag off calls directly without cache', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '0')
    let calls = 0
    const fn = async () => ({ n: ++calls })
    expect(await runComputerSnapshot({ app: 'a', off: 1 }, fn)).toEqual({ n: 1 })
    expect(await runComputerSnapshot({ app: 'a', off: 1 }, fn)).toEqual({ n: 2 })
    expect(precheck).not.toHaveBeenCalled()
  })

  it('snapshot cache is keyed and isolates options, with fallback on miss', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '1')
    let calls = 0
    const fn = async () => ({ n: ++calls })
    const first = await runComputerSnapshot({ app: 'a', cacheKey: 1 }, fn)
    const second = await runComputerSnapshot({ app: 'a', cacheKey: 1 }, fn)
    expect(second).toBe(first)
    expect(calls).toBe(1)
    expect(await runComputerSnapshot({ app: 'b', cacheKey: 1 }, fn)).toEqual({ n: 2 })
    expect(await runComputerSnapshot({ app: 'a', cacheKey: 2 }, fn)).toEqual({ n: 3 })
  })

  it('policy denial blocks action call', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '1')
    precheck.mockImplementationOnce(async () => ({ allowed: false, reason: 'denied' }))
    let called = false
    await expect(
      runComputerAction('click', async () => {
        called = true
        return 1
      })
    ).rejects.toThrow('denied')
    expect(called).toBe(false)
  })

  it('exclusive actions serialize', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '1')
    const order: string[] = []
    const a = runComputerAction('click', async () => {
      order.push('a-start')
      await new Promise((r) => setTimeout(r, 20))
      order.push('a-end')
    })
    const b = runComputerAction('typeText', async () => {
      order.push('b-start')
      order.push('b-end')
    })
    await Promise.all([a, b])
    expect(order.indexOf('a-end')).toBeLessThan(order.indexOf('b-start'))
  })
})

describe('computer snapshot invalidation', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    clearComputerSnapshotCache()
    precheck.mockReset()
    precheck.mockImplementation(async () => ({ allowed: true }))
  })

  it('action invalidates prior snapshot cache even when action fails', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '1')
    clearComputerSnapshotCache()
    let snapshotCalls = 0
    const snap = () =>
      runComputerSnapshot({ app: 'a', inv: 1 }, async () => ({ n: ++snapshotCalls }))
    expect(await snap()).toEqual({ n: 1 })
    expect(await snap()).toEqual({ n: 1 })
    await expect(
      runComputerAction('click', async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(await snap()).toEqual({ n: 2 })
  })

  it('team policy denial blocks snapshot and action', async () => {
    vi.stubEnv('ORCA_SPEED_STREAMING', '1')
    vi.mocked(assertTeamAllowsComputerUse).mockImplementation(() => {
      throw new Error('computer use disabled')
    })
    let snapshotCalled = false
    await expect(
      runComputerSnapshot({ app: 'a' }, async () => {
        snapshotCalled = true
        return {}
      })
    ).rejects.toThrow('computer use disabled')
    expect(snapshotCalled).toBe(false)
    let actionCalled = false
    await expect(
      runComputerAction('click', async () => {
        actionCalled = true
      })
    ).rejects.toThrow('computer use disabled')
    expect(actionCalled).toBe(false)
  })
})
