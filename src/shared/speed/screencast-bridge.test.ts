import { describe, expect, it } from 'vitest'
import { ObservationStream } from './observation-stream'
import { bridgeScreencastFrame } from './screencast-bridge'

describe('bridgeScreencastFrame', () => {
  it('pushes frame into stream', () => {
    const s = new ObservationStream()
    bridgeScreencastFrame(s, 'frame1')
    expect(s.latest()?.data).toBe('frame1')
  })
})
