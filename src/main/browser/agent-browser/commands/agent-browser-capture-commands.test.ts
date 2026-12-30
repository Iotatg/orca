import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, nativeImage: {} }))
import { computeCssScaledWidth } from './agent-browser-capture-commands'
import { AgentBrowserCaptureCommands } from './agent-browser-capture-commands'
import {
  clearPageObservationStream,
  getPageObservationStream,
  invalidatePageObservation
} from '../../../../shared/speed/observation-stream'

const makeExecutor = (captureCounter: { calls: number }, wcId = 77) =>
  ({
    enqueueTargetedCommand: async (
      _w: unknown,
      _p: unknown,
      cb: (s: string, t: unknown) => Promise<unknown>
    ) => cb('s', { webContentsId: wcId, browserPageId: 'p' }),
    execAgentBrowser: async () => {
      captureCounter.calls++
      throw new Error('capture-invoked')
    },
    requireTargetWebContents: () => ({ id: wcId, debugger: {} }),
    getWebContents: () => null,
    resolveCommandTarget: () => ({ webContentsId: wcId })
  }) as never

describe('computeCssScaledWidth', () => {
  it('returns null when dimensions are invalid', () => {
    expect(computeCssScaledWidth(0, 100, 100, 100)).toBeNull()
    expect(computeCssScaledWidth(100, 100, 0, 100)).toBeNull()
  })
  it('returns null when no scaling needed', () => {
    expect(computeCssScaledWidth(100, 100, 100, 100)).toBeNull()
  })
  it('returns target width when scaling needed', () => {
    expect(computeCssScaledWidth(200, 200, 100, 100)).toBe(100)
  })
})

describe('streamed frame consumer', () => {
  afterEach(() => {
    clearPageObservationStream(77)
    delete process.env.ORCA_SPEED_STREAMING
  })

  it('returns fresh page frame without invoking CLI capture', async () => {
    process.env.ORCA_SPEED_STREAMING = '1'
    const stream = getPageObservationStream(77, 'png')
    stream.push('streamed-frame')
    const counter = { calls: 0 }
    const cmds = new AgentBrowserCaptureCommands(makeExecutor(counter))
    const res = await cmds.screenshot({ format: 'png' } as never, 'w', 'p')
    expect(res.data).toBe('streamed-frame')
    expect(counter.calls).toBe(0)
  })

  it('pre-action streamed frame does not satisfy post-action screenshot', async () => {
    process.env.ORCA_SPEED_STREAMING = '1'
    const stream = getPageObservationStream(77, 'png')
    stream.push('pre-action')
    invalidatePageObservation(77)
    const counter = { calls: 0 }
    const cmds = new AgentBrowserCaptureCommands(makeExecutor(counter))
    await expect(cmds.screenshot({ format: 'png' } as never, 'w', 'p')).rejects.toThrow(
      'capture-invoked'
    )
    expect(counter.calls).toBe(1)
  })

  it('does not cache explicit capture results', async () => {
    process.env.ORCA_SPEED_STREAMING = '1'
    const counter = { calls: 0 }
    const cmds = new AgentBrowserCaptureCommands(makeExecutor(counter))
    await expect(cmds.screenshot({ format: 'png' } as never, 'w', 'p')).rejects.toThrow(
      'capture-invoked'
    )
    await expect(cmds.screenshot({ format: 'png' } as never, 'w', 'p')).rejects.toThrow(
      'capture-invoked'
    )
    expect(counter.calls).toBe(2)
  })
})
