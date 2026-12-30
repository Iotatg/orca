import type { ObservationStream } from './observation-stream'

export function bridgeScreencastFrame(stream: ObservationStream, frameData: string): void {
  stream.push(frameData)
}
