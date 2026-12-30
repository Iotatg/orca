import { BrowserError } from '../../browser-error'
import { sendGuestCdpCommand } from '../../cdp/debugger/guest-cdp-command'
import { redactKagiSessionToken } from '../../../../shared/browser/navigation/browser-url'
import { ORCA_TAB_SESSION_PREFIX } from '../session-lifecycle/agent-browser-session-name'
import { acquireElectronDebugger } from '../../cdp/debugger/electron-debugger-lease'
import { withTimeout, SCREENSHOT_TIMEOUT_MS } from '../../cdp/commands/cdp-screenshot'
import { type WebContents, app, nativeImage } from 'electron'
import type { BrowserScreenshotOptions } from '../../../../shared/rpc-contract/browser/browser-observation-params'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import type {
  BrowserScreenshotResult,
  BrowserEvalResult,
  BrowserPdfResult
} from '../../../../shared/browser/runtime/runtime-browser-contracts'
import { captureFullPageScreenshot } from '../../cdp/commands/cdp-full-page-screenshot'
import {
  agentBrowserScreenshotArgs,
  readAgentBrowserScreenshot
} from '../observation/agent-browser-screenshot-arguments'
import { readRasterImageDimensions } from '../../../../shared/file-preview/raster-image-dimensions'
import { captureRemoteCliBrowserWorkBound } from '../../../runtime/desktop-browser-bridge/remote-cli-browser-scope'
import {
  throwIfSignalAborted,
  waitForPromiseWithSignal
} from '../../../../shared/concurrency/abort-signal-reason'
import { errorMessage } from '../../../../shared/errors/error-message'
import { readRemoteCliAdmittedPage } from '../../routing/input-ownership/remote-cli-page-admission'
import type { AgentBrowserCommandExecutor } from '../command-queue/agent-browser-command-executor'
import { readPageObservation } from '../../../../shared/speed/observation-stream'
import { ActionScheduler } from '../../../../shared/speed/scheduler'
import { runPolicyPrecheck } from '../../../../shared/speed/safety'

const speedScheduler = new ActionScheduler(4)

export class AgentBrowserCaptureCommands {
  constructor(
    private readonly executor: Pick<
      AgentBrowserCommandExecutor,
      | 'browserManager'
      | 'createPageUnavailableError'
      | 'enqueueTargetedCommand'
      | 'execAgentBrowser'
      | 'getWebContents'
      | 'requireTargetWebContents'
      | 'resolveCommandTarget'
    >
  ) {}

  async screenshot(
    options: BrowserScreenshotOptions,
    worktreeId?: string,
    browserPageId?: string
  ): Promise<BrowserScreenshotResult> {
    if (speedStreamingEnabled()) {
      const policy = await runPolicyPrecheck('read:screenshot')
      if (!policy.allowed) {
        throw new BrowserError('browser_error', policy.reason ?? 'Screenshot denied by policy')
      }
    }
    const runCapture = () =>
      this.executor.enqueueTargetedCommand(
        worktreeId,
        browserPageId,
        async (sessionName, target) => {
          if (speedStreamingEnabled() && !options.ifChanged) {
            const frame = readPageObservation(target.webContentsId, options.format ?? 'png')
            if (frame) {
              return { data: frame.data, format: options.format ?? 'png' }
            }
          }
          const wc = this.executor.requireTargetWebContents(target)
          const raw = await this.executor.execAgentBrowser(
            sessionName,
            agentBrowserScreenshotArgs(options, { outputDir: app.getPath('temp') }),
            { cliArgv: true }
          )
          const format = options.format ?? 'png'
          const result = await readAgentBrowserScreenshot(raw, format, (bytes) =>
            encodeInCssPixels(bytes, format, wc)
          )
          return result
        }
      )
    if (!speedStreamingEnabled()) {
      return runCapture()
    }
    return speedScheduler.schedule({
      id: `screenshot:${worktreeId ?? ''}:${browserPageId ?? ''}`,
      run: runCapture
    })
  }

  async fullPageScreenshot(
    format?: string,
    worktreeId?: string,
    browserPageId?: string
  ): Promise<BrowserScreenshotResult> {
    return this.executor.enqueueTargetedCommand(
      worktreeId,
      browserPageId,
      async (_sessionName, target) => {
        const wc = this.executor.requireTargetWebContents(target)
        try {
          return await captureFullPageScreenshot(wc, format === 'jpeg' ? 'jpeg' : 'png', () =>
            this.executor.browserManager.paintHolds.holdPaintForScreenshot(target.webContentsId)
          )
        } catch (error) {
          throw new BrowserError('browser_error', (error as Error).message)
        }
      }
    )
  }

  async evaluate(
    expression: string,
    worktreeId?: string,
    browserPageId?: string,
    signal?: AbortSignal
  ): Promise<BrowserEvalResult> {
    // Capture the host's scope before the queue can run this command elsewhere.
    const bound = captureRemoteCliBrowserWorkBound()
    return this.executor.enqueueTargetedCommand(
      worktreeId,
      browserPageId,
      async (_sessionName, target) => {
        throwIfSignalAborted(signal)
        const wc = this.executor.requireTargetWebContents(target)
        let releaseDebugger = (): void => {}
        try {
          releaseDebugger = acquireElectronDebugger(wc).release
          // A caller leaving frees the page queue but does not terminate its script.
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Runtime.evaluate with returnByValue always answers this CDP shape; unchanged from before the bound.
          const { result, exceptionDetails } = (await waitForPromiseWithSignal(
            bound(
              sendGuestCdpCommand(wc, 'Runtime.evaluate', {
                expression,
                returnByValue: true,
                awaitPromise: true
              }),
              () => void wc.debugger.sendCommand('Runtime.terminateExecution').catch(() => {})
            ),
            signal
          )) as {
            result: { value?: unknown; description?: string }
            exceptionDetails?: { text: string; exception?: { description?: string } }
          }
          if (exceptionDetails) {
            throw new BrowserError(
              'browser_eval_error',
              exceptionDetails.exception?.description ?? exceptionDetails.text
            )
          }

          const currentTarget = this.executor.resolveCommandTarget(worktreeId, target.browserPageId)
          if (currentTarget.webContentsId !== target.webContentsId) {
            throw new BrowserError(
              'browser_tab_changed',
              `Browser page ${target.browserPageId} changed while evaluating; retry the command`
            )
          }
          return {
            result:
              result.value !== undefined
                ? typeof result.value === 'object' && result.value !== null
                  ? JSON.stringify(result.value)
                  : String(result.value)
                : (result.description ?? ''),
            origin: redactKagiSessionToken(wc.getURL())
          }
        } catch (error) {
          if (error instanceof BrowserError) {
            throw error
          }
          if (!this.executor.getWebContents(target.webContentsId)) {
            throw this.executor.createPageUnavailableError(
              `${ORCA_TAB_SESSION_PREFIX}${target.browserPageId}`
            )
          }
          throw new BrowserError(
            'browser_error',
            `Failed to evaluate in browser page ${target.browserPageId}: ${errorMessage(error)}`
          )
        } finally {
          releaseDebugger()
        }
      },
      { ensureSession: false, pageAction: true, signal }
    )
  }

  async pdf(worktreeId?: string, browserPageId?: string): Promise<BrowserPdfResult> {
    // Native printing avoids helper CDP hangs and lays out undrawn pages without a paint hold.
    return this.executor.enqueueTargetedCommand(
      worktreeId,
      browserPageId,
      async (_sessionName, target) => {
        const wc = this.executor.getWebContents(target.webContentsId)
        if (!wc) {
          throw new BrowserError('browser_no_tab', 'Tab is no longer available')
        }
        const buffer = await readRemoteCliAdmittedPage(wc.id, () =>
          wc.printToPDF({ printBackground: true, preferCSSPageSize: true })
        )
        return { data: buffer.toString('base64') }
      }
    )
  }
}

// Pure scaling decision: returns the target CSS-pixel width, or null when no resize is needed/possible.
export function computeCssScaledWidth(
  imageWidth: number,
  imageHeight: number,
  clientWidth: number,
  clientHeight: number
): number | null {
  if (imageWidth <= 0 || imageHeight <= 0 || clientWidth <= 0 || clientHeight <= 0) {
    return null
  }
  const scale = Math.max(clientWidth / imageWidth, clientHeight / imageHeight)
  if (!(scale > 0)) {
    return null
  }
  const cssWidth = Math.round(imageWidth * scale)
  if (cssWidth <= 0 || cssWidth === imageWidth) {
    return null
  }
  return cssWidth
}

export function speedStreamingEnabled(): boolean {
  return process.env.ORCA_SPEED_STREAMING === '1'
}

const CssViewportMetrics = lazyZodSchema(() =>
  z.object({
    cssVisualViewport: z.object({ clientWidth: z.number(), clientHeight: z.number() })
  })
)

const layoutMetricsCache = new Map<number, { metrics: unknown; expiresAt: number }>()
const LAYOUT_METRICS_CACHE_TTL_MS = 250

export function readCachedLayoutMetrics(wc: WebContents): unknown | null {
  const entry = layoutMetricsCache.get(wc.id)
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) {
      layoutMetricsCache.delete(wc.id)
    }
    return null
  }
  return entry.metrics
}

export function cacheLayoutMetrics(wc: WebContents, metrics: unknown): void {
  layoutMetricsCache.set(wc.id, { metrics, expiresAt: Date.now() + LAYOUT_METRICS_CACHE_TTL_MS })
}

export function clearLayoutMetricsCache(): void {
  layoutMetricsCache.clear()
}

// Captures come back in device pixels (HiDPI, zoom, emulated DPR); CSS pixels keep x/y equal to page coordinates.
async function encodeInCssPixels(
  bytes: Buffer,
  format: 'png' | 'jpeg',
  wc: WebContents
): Promise<string> {
  let release = (): void => {}
  let metrics: unknown
  const cached = readCachedLayoutMetrics(wc)
  if (cached) {
    metrics = cached
  } else {
    try {
      release = acquireElectronDebugger(wc).release
      metrics = await withTimeout(
        sendGuestCdpCommand(wc, 'Page.getLayoutMetrics', {}),
        SCREENSHOT_TIMEOUT_MS,
        'Screenshot timed out — the browser page did not respond.'
      )
      cacheLayoutMetrics(wc, metrics)
    } catch (error) {
      if (error instanceof BrowserError) {
        throw error
      }
      throw new BrowserError('browser_error', `Screenshot failed: ${errorMessage(error)}`)
    } finally {
      release()
    }
  }
  const viewport = CssViewportMetrics.safeParse(metrics)
  const size = readRasterImageDimensions(bytes)
  if (!viewport.success || !size || size.width === 0 || size.height === 0) {
    return bytes.toString('base64')
  }
  // The viewport sizes leave out scrollbars the image includes; the axis without one gives the true ratio.
  const { clientWidth, clientHeight } = viewport.data.cssVisualViewport
  const cssWidth = computeCssScaledWidth(size.width, size.height, clientWidth, clientHeight)
  if (cssWidth === null || cssWidth === size.width) {
    return bytes.toString('base64')
  }
  const resized = nativeImage.createFromBuffer(bytes).resize({ width: cssWidth, quality: 'best' })
  return (format === 'jpeg' ? resized.toJPEG(90) : resized.toPNG()).toString('base64')
}
