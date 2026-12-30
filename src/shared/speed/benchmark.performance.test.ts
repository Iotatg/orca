import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, nativeImage: {} }))
import { ObservationStream } from './observation-stream'
import { ActionScheduler } from './scheduler'
import {
  cacheLayoutMetrics,
  clearLayoutMetricsCache,
  readCachedLayoutMetrics
} from '../../main/browser/agent-browser/commands/agent-browser-capture-commands'
import { AgentBrowserCaptureCommands } from '../../main/browser/agent-browser/commands/agent-browser-capture-commands'
import { clearPageObservationStream, getPageObservationStream } from './observation-stream'

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

describe('speed benchmark', () => {
  afterEach(() => {
    delete process.env.ORCA_SPEED_STREAMING
    clearPageObservationStream(900)
  })

  it('runs microbenchmarks and emits BENCH_JSON', async () => {
    const N = 10_000
    const stream = new ObservationStream({ coalesce: true, maxQueue: 4 })
    for (let i = 0; i < 1000; i++) {
      stream.push('warm')
    }
    const lat: number[] = []
    const t0 = performance.now()
    for (let i = 0; i < N; i++) {
      const a = performance.now()
      stream.push(`frame-${i}`)
      const frame = stream.latest()
      const b = performance.now()
      if (!frame || frame.data !== `frame-${i}`) {
        throw new Error('latest mismatch')
      }
      lat.push(b - a)
    }
    const total = performance.now() - t0
    lat.sort((a, b) => a - b)
    const streamResult = {
      pushes: N,
      throughputPerSec: Math.round(N / (total / 1000)),
      p50_ms: percentile(lat, 50),
      p95_ms: percentile(lat, 95),
      coalescedQueueSize: stream.size()
    }

    const backpressure = new ObservationStream({ coalesce: false, maxQueue: 4 })
    for (let i = 0; i < N; i++) {
      backpressure.push(`f-${i}`)
    }
    const backpressureSize = backpressure.size()
    expect(backpressureSize).toBe(4)

    const scheduler = new ActionScheduler(4)
    const readStart = performance.now()
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        scheduler.schedule({
          id: `r${i}`,
          run: () => new Promise((resolve) => setTimeout(resolve, 40))
        })
      )
    )
    const readsWallMs = performance.now() - readStart

    const serialStart = performance.now()
    for (let i = 0; i < 4; i++) {
      await scheduler.schedule({
        id: `s${i}`,
        exclusive: true,
        run: () => new Promise((resolve) => setTimeout(resolve, 40))
      })
    }
    const exclusiveWallMs = performance.now() - serialStart

    process.env.ORCA_SPEED_STREAMING = '1'
    clearPageObservationStream(900)
    const pageStream = getPageObservationStream(900, 'png')
    const counter = { calls: 0 }
    const executor = {
      enqueueTargetedCommand: async (
        _w: unknown,
        _p: unknown,
        cb: (s: string, t: unknown) => Promise<unknown>
      ) => cb('s', { webContentsId: 900, browserPageId: 'p' }),
      execAgentBrowser: async () => {
        counter.calls++
        throw new Error('fallback-capture')
      },
      requireTargetWebContents: () => ({ id: 900 }),
      getWebContents: () => null,
      resolveCommandTarget: () => ({ webContentsId: 900 })
    } as never
    const cmds = new AgentBrowserCaptureCommands(executor)
    const bypassStart = performance.now()
    const bypassIterations = 1000
    for (let i = 0; i < bypassIterations; i++) {
      pageStream.push(`stream-${i}`)
      const res = await cmds.screenshot({ format: 'png' } as never, 'w', 'p')
      if (res.data !== `stream-${i}`) {
        throw new Error('stream bypass mismatch')
      }
    }
    const bypassTotal = performance.now() - bypassStart
    clearPageObservationStream(900)
    await expect(cmds.screenshot({ format: 'png' } as never, 'w', 'p')).rejects.toThrow(
      'fallback-capture'
    )
    const fallbackCalls = counter.calls

    const fakeWc = { id: 12345 } as never
    for (let i = 0; i < 100; i++) {
      cacheLayoutMetrics(fakeWc, { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } })
      readCachedLayoutMetrics(fakeWc)
    }
    const cacheStart = performance.now()
    const cacheIterations = 100_000
    for (let i = 0; i < cacheIterations; i++) {
      cacheLayoutMetrics(fakeWc, { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } })
      readCachedLayoutMetrics(fakeWc)
    }
    const cacheTotal = performance.now() - cacheStart
    clearLayoutMetricsCache()

    const result = {
      node: process.version,
      stream: streamResult,
      backpressureSize,
      scheduler: {
        reads4x40ms_wall_ms: +readsWallMs.toFixed(2),
        exclusive4x40ms_wall_ms: +exclusiveWallMs.toFixed(2),
        maxConcurrency: 4
      },
      screenshotPath: {
        note: 'fake executor; not real Electron/CDP; no real browser latency',
        bypassIterations,
        bypassAvg_ms: +(bypassTotal / bypassIterations).toFixed(4),
        fallbackCaptureCalls: fallbackCalls
      },
      layoutMetricsCache: {
        note: 'in-memory simulated cache hit, not CDP latency',
        iterations: cacheIterations,
        avg_us: +((cacheTotal / cacheIterations) * 1000).toFixed(3)
      }
    }
    console.log(`BENCH_JSON:${JSON.stringify(result)}`)
    writeFileSync(
      `benchmark-results-${process.env.BENCH_RUN ?? '0'}.json`,
      JSON.stringify(result, null, 2)
    )
    expect(result.screenshotPath.fallbackCaptureCalls).toBe(1)
    expect(readsWallMs).toBeLessThan(exclusiveWallMs)
    expect(streamResult.coalescedQueueSize).toBe(1)
  })
})
