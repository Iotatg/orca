import { describe, expect, it } from 'vitest'
import { ObservationStream } from './observation-stream'

describe('ObservationStream', () => {
  it('coalesces to latest frame', () => {
    const s = new ObservationStream({ coalesce: true })
    s.push('a')
    s.push('b')
    expect(s.size()).toBe(1)
    expect(s.latest()?.data).toBe('b')
  })

  it('backpressure drops old frames', () => {
    const s = new ObservationStream({ coalesce: false, maxQueue: 2 })
    s.push('a')
    s.push('b')
    s.push('c')
    expect(s.size()).toBe(2)
    expect(s.latest()?.data).toBe('c')
  })

  it('subscribe and close', () => {
    const s = new ObservationStream()
    const seen: string[] = []
    const unsub = s.subscribe((f) => seen.push(f.data))
    s.push('x')
    unsub()
    s.push('y')
    expect(seen).toEqual(['x'])
    s.close()
    expect(s.isClosed()).toBe(true)
  })
})

import {
  clearPageObservationStream,
  getPageObservationStream,
  invalidatePageObservation,
  readPageObservation
} from './observation-stream'

describe('page observation navigation invalidation', () => {
  it('pre-navigation frame cannot satisfy post-navigation read', () => {
    clearPageObservationStream(42)
    const s = getPageObservationStream(42, 'png')
    s.push('pre-nav')
    expect(readPageObservation(42, 'png')?.data).toBe('pre-nav')
    invalidatePageObservation(42)
    expect(readPageObservation(42, 'png')).toBeNull()
    s.push('post-nav')
    expect(readPageObservation(42, 'png')?.data).toBe('post-nav')
    clearPageObservationStream(42)
  })
})
