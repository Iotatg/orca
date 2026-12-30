# Orca Speed Report

## Files changed

Modified:

- src/main/browser/agent-browser/commands/agent-browser-capture-commands.ts
- src/main/browser/agent-browser/command-queue/agent-page-commands.ts
- src/main/browser/cdp/screencast/browser-screencast-stream.ts
- src/main/runtime/rpc/methods/computer/computer.ts

Added:

- src/shared/speed/{observation-stream.ts,scheduler.ts,safety.ts,screencast-bridge.ts} + tests
- src/main/browser/agent-browser/commands/agent-browser-capture-commands.test.ts
- src/main/runtime/rpc/methods/computer/computer.test.ts
- SPEED_REPORT.md, docs/SPEED_ARCHITECTURE.md (docs/ ignored by repo)

## Correctness/safety fixes in this pass

1. Computer snapshot cache cleared on action start and completion (finally), including failed actions.
2. Browser screenshot explicit-capture cache removed; only live streamed frames reused; input actions invalidate page observation.
3. Computer boundary now calls real `assertTeamAllowsComputerUse()` before snapshot/action (tested denial).
4. ActionScheduler rewritten with reader/exclusive gate (exclusive waits active reads, blocks new readers, max concurrency, event waiters).

## Tests / commands

- `pnpm test src/shared/speed src/main/browser/agent-browser/commands/agent-browser-capture-commands.test.ts src/main/runtime/rpc/methods/computer/computer.test.ts` -> 5 files, 21 tests passed.
- `pnpm tc:node` -> No type errors in 24,406 files.

## Measured evidence

- Stream-consumer integration test proves fresh frame avoids CLI capture (capture calls == 0); fallback test proves invalidated frame invokes capture; computer tests prove cache invalidation and policy denial. No wall-clock benchmark.

## Rollout / rollback

Enable `ORCA_SPEED_STREAMING=1`; unset to rollback. Flag off path unchanged.

## Remaining gaps

- Native computer-use sidecar has no push/video streaming protocol (`src/main/computer/sidecar-transport/sidecar-client.ts`).
- Browser-specific policy hook is an extension point only; no real browser policy gate wired.

## Benchmark section (see BENCHMARK.md for raw results)

- Reproducible perf test: `src/shared/speed/benchmark.performance.test.ts`, ran 3x, all passed.
- ObservationStream: 1.39-2.65M pushes/s, p50 ~0.12-0.15µs, p95 ~0.23-0.44µs, coalesce queue=1; backpressure queue bounded to 4.
- ActionScheduler: 4x40ms concurrent reads ~40.6ms vs exclusive serial ~161.3ms.
- Screenshot path: fake-executor fresh-stream bypass avg ~2.3-2.5µs, fallback capture calls=0; after invalidation fallback=1. Not real browser latency.
- Skydive public claims (~17x/~26x; OSWorld ~2min vs ~11min) are not directly comparable; no end-to-end Orca ratio claimed.
