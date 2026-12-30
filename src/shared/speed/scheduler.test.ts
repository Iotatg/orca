import { describe, expect, it } from 'vitest'
import { ActionScheduler } from './scheduler'

describe('ActionScheduler', () => {
  it('serializes exclusive tasks', async () => {
    const s = new ActionScheduler()
    const order: string[] = []
    const a = s.schedule({
      id: 'a',
      run: async () => {
        order.push('a-start')
        await new Promise((r) => setTimeout(r, 20))
        order.push('a-end')
        return 1
      },
      exclusive: true
    })
    const b = s.schedule({
      id: 'b',
      run: async () => {
        order.push('b-start')
        order.push('b-end')
        return 2
      },
      exclusive: true
    })
    const res = await Promise.all([a, b])
    expect(res).toEqual([1, 2])
    expect(order.indexOf('a-end')).toBeLessThan(order.indexOf('b-start'))
  })

  it('runs read-only concurrently', async () => {
    const s = new ActionScheduler()
    const started: string[] = []
    const a = s.schedule({
      id: 'a',
      run: async () => {
        started.push('a')
        await new Promise((r) => setTimeout(r, 30))
        return 'a'
      }
    })
    const b = s.schedule({
      id: 'b',
      run: async () => {
        started.push('b')
        await new Promise((r) => setTimeout(r, 30))
        return 'b'
      }
    })
    await new Promise((r) => setTimeout(r, 5))
    expect(started).toContain('a')
    expect(started).toContain('b')
    await Promise.all([a, b])
  })
})

describe('ActionScheduler reader/exclusive gate', () => {
  it('exclusive waits for active reads and blocks new readers until done', async () => {
    const s = new ActionScheduler(4)
    const order: string[] = []
    const r1 = s.schedule({
      id: 'r1',
      run: async () => {
        order.push('r1-start')
        await new Promise((r) => setTimeout(r, 20))
        order.push('r1-end')
      }
    })
    const ex = s.schedule({
      id: 'ex',
      exclusive: true,
      run: async () => {
        order.push('ex-start')
        order.push('ex-end')
      }
    })
    const r2 = s.schedule({
      id: 'r2',
      run: async () => {
        order.push('r2')
      }
    })
    await Promise.all([r1, ex, r2])
    expect(order.indexOf('r1-end')).toBeLessThan(order.indexOf('ex-start'))
    expect(order.indexOf('ex-end')).toBeLessThan(order.indexOf('r2'))
  })

  it('limits concurrent reads to maxConcurrency', async () => {
    const s = new ActionScheduler(2)
    let active = 0
    let peak = 0
    const job = () =>
      s.schedule({
        id: 'r',
        run: async () => {
          active++
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 10))
          active--
        }
      })
    await Promise.all([job(), job(), job(), job()])
    expect(peak).toBe(2)
  })
})
