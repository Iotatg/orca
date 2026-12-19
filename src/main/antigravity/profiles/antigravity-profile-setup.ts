import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { removeDirectoryLink } from '../../filesystem/merged-directory-link'
import * as bridge from './antigravity-profile-bridge'
import * as mirror from './antigravity-profile-mirror'
import * as paths from './antigravity-profile-paths'

export { isExcludedAntigravityProfileName } from './antigravity-profile-bridge'
export * from './antigravity-profile-credentials'

const { ANTIGRAVITY_PROFILE_APP_DATA_DIR_NAME: APP, ensureAntigravityProfileDir: ensureDir } = paths
const HOOKS_REL = 'config/hooks.json'
const INST_ID_REL = `${APP}/installation_id`
const ABSENT: bridge.ValidatedExternalSource = { status: 'absent' }
const profileSetupLocks = new Map<string, Promise<unknown>>()

export const ANTIGRAVITY_BRIDGED_DIRS = [
  'config/rules',
  'config/skills',
  'skills',
  `${APP}/skills`
] as const
export const ANTIGRAVITY_BRIDGED_FILES = [
  'GEMINI.md',
  'AGENTS.md',
  'config/skills.json',
  'config/mcp_config.json',
  'config/config.json',
  HOOKS_REL,
  `${APP}/mcp_oauth_tokens.json`,
  `${APP}/settings.json`
] as const
export const ANTIGRAVITY_HISTORY_DIRS = [`${APP}/conversations`, `${APP}/brain`] as const
export type PreparedExternalBridge = {
  userGemini: string
  geminiRoot: bridge.ExternalGeminiRoot
  platform: NodeJS.Platform
  warnings: string[]
  links: Map<string, bridge.ValidatedExternalSource>
  mirrors: Map<string, mirror.ScannedMirrorDir>
  copies: Map<string, bridge.BoundedReadOutcome>
  mirrorBudget: mirror.MirrorBudget
}
const isCopiedFile = (rel: string, platform: NodeJS.Platform) =>
  platform === 'win32' || rel === HOOKS_REL

async function withCanonicalProfileLock<T>(
  userDataDir: string,
  accountId: string,
  platform: NodeJS.Platform,
  fn: () => Promise<T>
): Promise<T> {
  const raw = paths.antigravityProfileDir(userDataDir, accountId)
  const canonical =
    (await fs.realpath(raw).catch(() => null)) ??
    (await fs
      .realpath(resolve(userDataDir))
      .then((r) => join(r, paths.ANTIGRAVITY_PROFILES_DIR_NAME, accountId))
      .catch(() => raw))
  const key =
    platform === 'win32' || process.platform === 'win32' ? canonical.toLowerCase() : canonical
  const next = (profileSetupLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn)
  profileSetupLocks.set(key, next)
  const release = () => {
    if (profileSetupLocks.get(key) === next) {
      profileSetupLocks.delete(key)
    }
  }
  next.then(release, release)
  return next
}

/** Scans external `~/.gemini` once so profile setup and O(N) vault migration reuse validated inputs. */
export async function scanExternalAntigravityBridgeSources(
  userHome: string,
  platform: NodeJS.Platform = process.platform,
  limits?: mirror.MirrorLimits
): Promise<PreparedExternalBridge> {
  const userGemini = join(userHome, '.gemini')
  const geminiRoot = await bridge.resolveExternalGeminiRoot(userGemini)
  const warnings = geminiRoot.status === 'error' ? [bridge.errorMessage(geminiRoot.error)] : []
  const mirrorBudget = { files: 0, bytes: 0, visitedDirs: 0, visitedEntries: 0, exhausted: false }
  const links = new Map<string, bridge.ValidatedExternalSource>()
  const mirrors = new Map<string, mirror.ScannedMirrorDir>()
  const copies = new Map<string, bridge.BoundedReadOutcome>()
  const srcOf = (rel: string) => bridge.joinRel(userGemini, rel)
  const record = <T extends bridge.ValidatedExternalSource | bridge.BoundedReadOutcome>(
    map: Map<string, T>,
    rel: string,
    res: T
  ) => {
    map.set(rel, res)
    if (res.status === 'rejected' || res.status === 'inconsistent') {
      warnings.push(res.reason)
    } else if (res.status === 'error' && geminiRoot.status === 'ok') {
      warnings.push(bridge.errorMessage(res.error))
    }
  }
  const dirMode = platform === 'win32' ? 'copy' : 'link'
  for (const rel of ANTIGRAVITY_BRIDGED_DIRS) {
    const scanned = await mirror.scanMirrorDirBounded(
      { geminiRoot, budget: mirrorBudget, platform, limits },
      rel,
      srcOf(rel),
      dirMode
    )
    mirrors.set(rel, scanned)
    warnings.push(...scanned.warnings)
  }
  for (const rel of [...ANTIGRAVITY_BRIDGED_FILES, INST_ID_REL]) {
    if (rel === INST_ID_REL || isCopiedFile(rel, platform)) {
      record(copies, rel, await bridge.readExternalSourceFile(geminiRoot, srcOf(rel)))
    } else {
      record(links, rel, await bridge.validateExternalSource(geminiRoot, srcOf(rel), 'file'))
    }
  }
  for (const rel of ANTIGRAVITY_HISTORY_DIRS) {
    record(links, rel, await bridge.validateExternalSource(geminiRoot, srcOf(rel), 'dir'))
  }
  return { userGemini, geminiRoot, platform, warnings, links, mirrors, copies, mirrorBudget }
}

/** Prepares an isolated Antigravity profile serialized per profile path without mutating `~/.gemini`. */
export async function prepareAntigravityProfile(input: {
  userDataDir: string
  accountId: string
  userHome: string
  platform?: NodeJS.Platform
  externalBridge?: PreparedExternalBridge
  mirrorLimits?: mirror.MirrorLimits
}) {
  const { userDataDir, accountId, userHome } = input
  const platform = input.platform ?? input.externalBridge?.platform ?? process.platform

  return withCanonicalProfileLock(userDataDir, accountId, platform, async () => {
    const scan =
      input.externalBridge ??
      (await scanExternalAntigravityBridgeSources(userHome, platform, input.mirrorLimits))
    const warnings = [...scan.warnings]
    const warn = (e: unknown) => void warnings.push(bridge.errorMessage(e))
    const failPathOrWarn = (e: unknown) => {
      if (e instanceof paths.AntigravityProfilePathError) {
        throw e
      }
      warn(e)
    }
    const { profileDir: dir, appDataDir } = await ensureDir(userDataDir, accountId, { userHome })
    const extCtx = { userGemini: scan.userGemini, geminiRoot: scan.geminiRoot, platform }
    const srcOf = (rel: string) => bridge.joinRel(scan.userGemini, rel)
    const dstOf = (rel: string) => bridge.joinRel(dir, rel)
    const loaded = await mirror.loadBridgeManifest(dir)
    const { manifest } = loaded
    const before = loaded.writable ? JSON.stringify(manifest) : null
    if (loaded.status === 'unreadable') {
      warnings.push(loaded.reason)
    }
    const syncLink = async (
      rel: string,
      fn: (expected?: string) => Promise<bridge.LinkSyncOutcome>
    ) => {
      const scannedLink = scan.links.get(rel) ?? ABSENT
      if (scannedLink.status === 'error') {
        return
      }
      if (scannedLink.status === 'rejected') {
        await (async () => {
          const { target, existing } = await mirror.inspectTarget(dir, rel)
          if (
            existing?.isSymbolicLink() &&
            (await mirror.isExternalLinkTarget(target, extCtx, rel))
          ) {
            await removeDirectoryLink(target)
          }
        })().catch(failPathOrWarn)
        return
      }
      const res = await fn(scannedLink.status === 'ok' ? scannedLink.realPath : undefined).catch(
        (e: unknown) => (failPathOrWarn(e), null)
      )
      if (res?.status === 'rejected') {
        warnings.push(res.reason)
      } else if (res?.status === 'error') {
        warn(res.error)
      }
    }

    try {
      for (const rel of ANTIGRAVITY_BRIDGED_DIRS) {
        const scanned = scan.mirrors.get(rel)
        if (scanned) {
          await (
            platform === 'win32'
              ? mirror.applyScannedMirrorDir(dir, rel, scanned, manifest, extCtx, warnings)
              : mirror.applyScannedPosixLinkDir(dir, rel, scanned, manifest, extCtx, warnings)
          ).catch(failPathOrWarn)
        }
      }
      for (const rel of ANTIGRAVITY_BRIDGED_FILES) {
        if (isCopiedFile(rel, platform)) {
          const read = scan.copies.get(rel)
          const mode = rel === HOOKS_REL ? (platform === 'win32' ? 0o444 : 0o400) : 0o600
          const op =
            read?.status === 'ok'
              ? mirror.writeManagedCopy(dir, rel, read.bytes, mode, manifest, { extCtx })
              : read?.status === 'absent'
                ? mirror.removeOwnedCopyIfUnmodified(dir, rel, manifest, { extCtx })
                : mirror.sanitizeCopyDestination(dir, rel, manifest, { extCtx })
          await op.catch(failPathOrWarn)
        } else {
          await syncLink(rel, (expectedRealPath) =>
            bridge.ensurePosixFileLink({
              profileDir: dir,
              targetPath: dstOf(rel),
              sourcePath: srcOf(rel),
              geminiRoot: scan.geminiRoot,
              platform,
              expectedRealPath
            })
          )
        }
      }
      const inst = scan.copies.get(INST_ID_REL)
      const instMode = platform === 'win32' ? 0o600 : 0o400
      await (
        inst?.status === 'ok'
          ? mirror.writeManagedCopy(dir, INST_ID_REL, inst.bytes, instMode, manifest, { extCtx })
          : mirror.sanitizeCopyDestination(dir, INST_ID_REL, manifest, { extCtx })
      ).catch(failPathOrWarn)

      const histCtx = {
        dir,
        realProfile: await fs.realpath(dir),
        platform,
        geminiRoot: scan.geminiRoot
      }
      for (const rel of ANTIGRAVITY_HISTORY_DIRS) {
        await syncLink(rel, (expected) =>
          bridge.ensureHistoryDirLink(histCtx, dstOf(rel), srcOf(rel), expected)
        )
      }
    } finally {
      if (loaded.writable && JSON.stringify(manifest) !== before) {
        await mirror.saveBridgeManifest(dir, manifest).catch(warn)
      }
    }
    return { profileDir: dir, appDataDir, warnings, mirrorBudget: scan.mirrorBudget }
  })
}
