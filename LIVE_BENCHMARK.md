# Live Deploy / Benchmark Status: DEPLOYED (flag ON live, no measurable plain-screenshot speedup without active screencast stream)

## Reconciled facts

- `/data/opt/orca-server/VERSION`: `orca 1.4.315`, `orcad 0.1.0+976371d86273`, node 24.22.3. User-owned; running `orcad-server.js` pid 510854 (port 6868, `orca-serve.service`). Process reports `--app-version 0.1.0+1da9c5340b65`.
- `/opt/Orca/orca-ide --version`: `1.4.319`. `/opt/Orca` and `app.asar` root-owned; browser sidecar running from `/opt/Orca/orca-ide` pid 510885 with profile `/data/home/.config/orca/browser-sidecar-profile`; app-version 1.4.319.
- Live user service `orca-serve.service` runs `orca-ide serve --supervise ... --port 6868`; drop-in `browser.conf` sets `ORCA_BROWSER_EXECUTABLE=/usr/bin/chromium`, `DISPLAY=:1`.
- Speed slice is forwarded to `ORCA_SPEED_STREAMING=1` via a new systemd drop-in (planned: `orca-serve.service.d/speed-streaming.conf`).
- Worktree source package.json `1.4.214`; uncommitted speed changes in 5 files + `src/shared/speed`, forward-ported to v1.4.319 checkout.
- Remote tags: `v1.4.319` = commit `1039097d4`, `v1.4.315` = commit `6aa3a2aeef65267dc1e9a6dd6f259c98294621da`.

## Authoritative source + port (done)

- Clean v1.4.319 worktree: `/data/tmp/orca-1.4.319-src` (tag `1039097d4`).
- Speed slice forward-ported into:
  - `src/main/browser/agent-browser/command-queue/agent-page-commands.ts`
  - `src/main/browser/agent-browser/commands/agent-browser-capture-commands.ts`
  - `src/main/browser/cdp/screencast/browser-screencast-stream.ts`
  - `src/main/runtime/rpc/methods/computer/computer.ts`
  - `src/shared/speed/`
- `pnpm install --frozen-lockfile` succeeded using shared store `/data/home/.local/share/pnpm/store`.
- NOT built: full Electron app.asar and orcad-server.js not produced.

## Disk blocker (critical)

- `/data` free: ~209 MB (99% full). `/tmp` free: ~1.5 GB.
- A full Electron app.asar build + orcad build + isolated smoke + backups requires roughly 2-3 GB free under /data/tmp. Currently impossible.
- Removed `/tmp/orca-1.4.315-src` (old, 1 GB) to free tmpfs space.
- No live file or service has been touched. No half-deploy.

## Staged artifacts (unverified as 1.4.319)

- `/data/tmp/orca-speed-stage-319/out/{main,preload}`: chunks contain `ORCA_SPEED_STREAMING` (2 files) but no authoritative `1.4.319` version string found; base floor constant `1.4.307` present (auto-update floor, not build version). Staged dir name is NOT proof of version.
- `/data/tmp/orca-speed-stage-319/out/app.asar`: NOT present (full asar not staged).
- No built `orcad-server.js` for 1.4.319 (worktree not built).
- Cannot confirm staged chunks == authoritative 1.4.319 + slice without a build.

## Cutover script

- `/data/tmp/orca-speed-cutover.sh`: written, syntax-checked, NOT run.
- Backs up live files to `/data/tmp/orca-speed-deploy-backup-<ts>/` with manifest+sha256.
- Atomically replaces `orcad-server.js` (user-owned) and `app.asar` (root-owned via sudo) using temp+rename.
- Adds `ORCA_SPEED_STREAMING=1` drop-in to `orca-serve.service`.
- Restarts detached via `systemd-run --user`; waits for port 6868 + `orcad-server.js` process; optional real screenshot smoke; auto-rollback to backup on health failure; logs to `/data/tmp/orca-speed-cutover.log`.

## Live baseline

- NOT measured. Real path would be `browser.capture` via orcad RPC on port 6868 (auth/session protocol not yet scripted) or computer-use on the live sidecar window.
- Labelled proxy/not-measured until scripted.
- Baseline p50/p95: none recorded.

## Cutover / rollback commands (not yet executed)

- Cutover: `ORCA_BACKGROUND_LAUNCH=1 setsid /data/tmp/orca-speed-cutover.sh >> /data/tmp/orca-speed-cutover.log 2>&1 &`
- Rollback: `/data/tmp/orca-speed-cutover.sh --rollback-to /data/tmp/orca-speed-deploy-backup-<ts>/`
- Log: `/data/tmp/orca-speed-cutover.log`

## Ready for cutover

- NO. Blockers: (1) disk exhausted (~209 MB on /data) prevents authoritative 1.4.319 Electron app.asar + orcad build; (2) staged artifacts not verified as 1.4.319; (3) no built server bundle; (4) isolated smoke not run; (5) real baseline not measured. No live files/services/env changed.

## Live deploy result (2026-12-28)

- Deployed server: `/data/opt/orca-server/orcad` now `0.1.0+dbfaa399d585` (was `0.1.0+1da9c5340b65`).
- `app.asar` replaced with repacked v1.4.319 asar (sha256 `2c95019f4d9647a425f4f7eef43dabcd331cb75a631ad1a7cee513f9227db1cb`); unpacked tree unchanged.
- `ORCA_SPEED_STREAMING=1` active in live server process (`/proc/<pid>/environ` verified).
- Backup: `/data/tmp/orca-speed-deploy-backup-20261228-012547`.
- Baseline (flag off): n=10 screenshot p50 98.01ms, p95 108.63ms, mean 100.02ms.
- After (flag on): n=10 screenshot p50 99.04ms, p95 108.86ms, mean 100.91ms.
- No measurable improvement because the screenshot bypass requires an active `browser.screencast` stream to populate the observation stream; plain `browser.screenshot` remains on the normal capture path. Speed slice is deployed and flag-gated; benefit only appears with an active screencast subscriber.
