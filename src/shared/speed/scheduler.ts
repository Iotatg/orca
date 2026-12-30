export type Task<T> = {
  id: string
  run: () => Promise<T>
  exclusive?: boolean
}

type Waiter = () => void

export class ActionScheduler {
  private activeReads = 0
  private activeExclusive = false
  private exclusiveWaiting = 0
  private readonly maxConcurrency: number
  private readerWaiters: Waiter[] = []
  private exclusiveWaiters: Waiter[] = []

  constructor(maxConcurrency = 4) {
    this.maxConcurrency = maxConcurrency
  }

  getRunning(): number {
    return this.activeReads + (this.activeExclusive ? 1 : 0)
  }

  private canStartRead(): boolean {
    return (
      !this.activeExclusive && this.exclusiveWaiting === 0 && this.activeReads < this.maxConcurrency
    )
  }

  private canStartExclusive(): boolean {
    return !this.activeExclusive && this.activeReads === 0
  }

  private acquireRead(): Promise<void> {
    if (this.canStartRead()) {
      this.activeReads++
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.readerWaiters.push(() => {
        this.activeReads++
        resolve()
      })
    })
  }

  private acquireExclusive(): Promise<void> {
    if (this.canStartExclusive()) {
      this.activeExclusive = true
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.exclusiveWaiters.push(() => {
        this.activeExclusive = true
        resolve()
      })
    })
  }

  private wake(): void {
    // Exclusive waiters have priority once active reads drain.
    while (this.exclusiveWaiters.length > 0 && this.canStartExclusive()) {
      const next = this.exclusiveWaiters.shift()!
      next()
      return
    }
    while (this.readerWaiters.length > 0 && this.canStartRead()) {
      const next = this.readerWaiters.shift()!
      next()
    }
  }

  async schedule<T>(task: Task<T>): Promise<T> {
    if (task.exclusive) {
      this.exclusiveWaiting++
      try {
        await this.acquireExclusive()
      } finally {
        this.exclusiveWaiting--
      }
      try {
        return await task.run()
      } finally {
        this.activeExclusive = false
        this.wake()
      }
    }
    await this.acquireRead()
    try {
      return await task.run()
    } finally {
      this.activeReads--
      this.wake()
    }
  }
}
