# Orca Speed Benchmark

## Environment

- Worktree: `/data/home/orca/workspaces/orca/orca-browser-speed`
- Runtime reported by test process: `process.version` v26.12.1 (repo pinned Bun test runtime)
- Flag: `ORCA_SPEED_STREAMING=1` for enabled-path sections; microbenchmarks of stream/scheduler do not depend on flag
- Command (3 runs): `BENCH_RUN=N pnpm test src/shared/speed/benchmark.performance.test.ts`
- All 3 runs passed. Raw JSON was emitted to `benchmark-results-{1,2,3}.json` (not kept).

## Raw results (3 runs)

### ObservationStream (N=10,000, coalesce=true, maxQueue=4)

| Run | Throughput  | p50         | p95         | coalesced queue size |
| --- | ----------- | ----------- | ----------- | -------------------- |
| 1   | 1,409,853/s | 0.000120 ms | 0.000231 ms | 1                    |
| 2   | 2,654,054/s | 0.000121 ms | 0.000261 ms | 1                    |
| 3   | 1,391,015/s | 0.000150 ms | 0.000441 ms | 1                    |

- Backpressure test (coalesce=false, N=10,000, maxQueue=4): queue bounded at 4. PASS.
- These are in-process memory operations (no IPC/serialization), not end-to-end browser latency.

### ActionScheduler (4 tasks x 40ms)

| Run | 4 concurrent reads wall | 4 exclusive tasks wall |
| --- | ----------------------- | ---------------------- |
| 1   | 40.62 ms                | 161.60 ms              |
| 2   | 40.59 ms                | 161.26 ms              |
| 3   | 40.72 ms                | 161.28 ms              |

- Concurrent reads overlap (~40.6ms vs ~161ms serial = ~4x). PASS.

### Screenshot path (enabled fresh-stream bypass vs fallback)

- Harness uses a fake executor (no real Electron/CDP/browser); timings are in-process only, NOT real browser latency.
- 1000 bypass iterations: avg 0.0023-0.0025 ms per call; fallback capture calls = 0.
- After invalidation: 1 fallback capture call recorded. PASS.

### Layout metrics cache

- In-memory simulated cache hit: 100,000 iterations, avg 0.097-0.119 µs. Not CDP latency.

## Skydive comparison (claims vs our measured slice)

| Metric                | Skydive public claim                     | Our measured slice                                                                              |
| --------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Own benchmark speedup | ~17x faster Default, ~26x faster Fastest | Not directly comparable; we have microbenchmarks only                                           |
| OSWorld 2.1 task time | ~2 min vs ~11 min baseline (~5.5x)       | Not measured; no desktop evaluation here                                                        |
| Screenshot path       | Continuous streaming architecture        | Fake-executor fresh-frame bypass (~2.5 µs, 0 fallback calls); real browser latency not measured |
| Scheduler             | Parallel perception/action               | 4 concurrent reads 40.6ms vs 161ms serial                                                       |
| Stream                | Continuous live stream                   | 1.4-2.65M pushes/s, p50 ~0.12µs, coalescing+backpressure verified                               |

## Honest caveats

- Orca is NOT yet an end-to-end Skydive equivalent: native computer-use sidecar lacks a streaming protocol and there is no full desktop evaluation.
- A true "Skydive se kitna" ratio cannot be claimed from these microbenchmarks.
- Live Orca 1.4.315 is unchanged until this worktree is deployed intentionally.
