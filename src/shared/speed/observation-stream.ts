export type ObservationFrame = {
  seq: number
  ts: number
  data: string
  width?: number
  height?: number
}

export type ObservationStreamOptions = {
  maxQueue?: number
  coalesce?: boolean
}

export class ObservationStream {
  private queue: ObservationFrame[] = []
  private seq = 0
  private closed = false
  private readonly maxQueue: number
  private readonly coalesce: boolean
  private listeners: ((f: ObservationFrame) => void)[] = []

  constructor(opts: ObservationStreamOptions = {}) {
    this.maxQueue = opts.maxQueue ?? 4
    this.coalesce = opts.coalesce ?? true
  }

  push(data: string, width?: number, height?: number): ObservationFrame {
    if (this.closed) {
      throw new Error('stream closed')
    }
    const frame: ObservationFrame = { seq: ++this.seq, ts: Date.now(), data, width, height }
    if (this.coalesce && this.queue.length > 0) {
      this.queue = [frame]
    } else {
      this.queue.push(frame)
      while (this.queue.length > this.maxQueue) {
        this.queue.shift()
      }
    }
    for (const l of this.listeners) {
      l(frame)
    }
    return frame
  }

  latest(): ObservationFrame | null {
    return this.queue.length ? this.queue.at(-1) : null
  }

  subscribe(cb: (f: ObservationFrame) => void): () => void {
    this.listeners.push(cb)
    return () => {
      this.listeners = this.listeners.filter((x) => x !== cb)
    }
  }

  invalidate(): void {
    this.queue = []
  }

  close(): void {
    this.closed = true
    this.queue = []
    this.listeners = []
  }

  isClosed(): boolean {
    return this.closed
  }

  size(): number {
    return this.queue.length
  }
}

export type PageObservationEntry = {
  stream: ObservationStream
  format: string
}

const pageObservationStreams = new Map<number, PageObservationEntry>()

export function getPageObservationStream(webContentsId: number, format: string): ObservationStream {
  const existing = pageObservationStreams.get(webContentsId)
  if (existing && existing.format === format) {
    return existing.stream
  }
  existing?.stream.close()
  const stream = new ObservationStream({ coalesce: true, maxQueue: 4 })
  pageObservationStreams.set(webContentsId, { stream, format })
  return stream
}

export function readPageObservation(
  webContentsId: number,
  format: string,
  maxAgeMs = 250
): ObservationFrame | null {
  const entry = pageObservationStreams.get(webContentsId)
  if (!entry || entry.format !== format) {
    return null
  }
  const latest = entry.stream.latest()
  if (!latest || Date.now() - latest.ts > maxAgeMs) {
    return null
  }
  return latest
}

export function invalidatePageObservation(webContentsId: number): void {
  pageObservationStreams.get(webContentsId)?.stream.invalidate()
}

export function clearPageObservationStream(webContentsId: number): void {
  const entry = pageObservationStreams.get(webContentsId)
  if (!entry) {
    return
  }
  entry.stream.close()
  pageObservationStreams.delete(webContentsId)
}
