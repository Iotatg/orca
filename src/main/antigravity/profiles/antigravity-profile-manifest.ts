import type { BigIntStats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDefinitiveAbsence } from '../../../shared/errors/definitive-filesystem-absence'
import { isDescendantOrEqualExact } from '../../filesystem/local-file-io/filesystem-path-containment'
import { lstatIfPresent, removeDirectoryLink } from '../../filesystem/merged-directory-link'
import * as bridge from './antigravity-profile-bridge'
import * as paths from './antigravity-profile-paths'

export type BridgeManifest = Record<string, string>
export type LoadedBridgeManifest =
  | { status: 'absent' | 'ok'; manifest: BridgeManifest; writable: true }
  | { status: 'unreadable'; manifest: BridgeManifest; writable: false; reason: string }
export type ExternalBridgeContext = {
  userGemini: string
  geminiRoot: bridge.ExternalGeminiRoot
  platform: NodeJS.Platform
}
export type TreeOpContext = {
  dir: string
  relRoot: string
  manifest: BridgeManifest
  extCtx?: ExternalBridgeContext
  seenIds?: ReadonlySet<string>
  warnings?: string[]
}
export class BridgeManifestError extends Error {}

export const BRIDGE_MANIFEST_MAX_BYTES = 1_048_576
export const MANIFEST_LINK_VALUE = 'symlink'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export const isOwnedHash = (v: unknown): v is string =>
  typeof v === 'string' && SHA256_HEX_RE.test(v)
const isValidValue = (v: unknown): v is string => v === MANIFEST_LINK_VALUE || isOwnedHash(v)
export const isCanonicalBridgeRelPath = (rel: string): boolean => !bridge.isUnsafeRelativePath(rel)
export const isCanonicalSubtreeRelPath = (rel: string, relRoot: string): boolean =>
  isCanonicalBridgeRelPath(relRoot) &&
  isCanonicalBridgeRelPath(rel) &&
  rel.startsWith(`${relRoot}/`)
export const isValidRel = (rel: string, relRoot?: string) =>
  relRoot ? isCanonicalSubtreeRelPath(rel, relRoot) : isCanonicalBridgeRelPath(rel)
export const fileIdentity = (info: Pick<BigIntStats, 'dev' | 'ino'> | undefined): string | null =>
  info && (info.dev !== 0n || info.ino !== 0n) ? `${info.dev}:${info.ino}` : null

const normPath = (p: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? p.replace(/^\\\\\?\\|[\\/]+$/g, '').toLowerCase() : resolve(p)
const isWithinRoot = (candidate: string, root: string, platform: NodeJS.Platform): boolean =>
  isDescendantOrEqualExact(normPath(candidate, platform), normPath(root, platform))

/** Verifies a profile symlink's live target points inside `~/.gemini` or matches its managed source. */
export async function isExternalLinkTarget(
  linkPath: string,
  extCtx: ExternalBridgeContext | undefined,
  rel?: string
): Promise<boolean> {
  if (!extCtx) {
    return false
  }
  const raw = await fs.readlink(linkPath).then(
    (dest) => resolve(dirname(linkPath), dest),
    () => null
  )
  if (raw === null) {
    return false
  }
  const { userGemini, geminiRoot, platform } = extCtx
  return (
    isWithinRoot(raw, userGemini, platform) ||
    (geminiRoot.status === 'ok' && isWithinRoot(raw, geminiRoot.realPath, platform)) ||
    (rel !== undefined &&
      normPath(raw, platform) === normPath(bridge.joinRel(userGemini, rel), platform))
  )
}

/** O(depth) ancestor-segment check against rejected paths without scanning the full rejected set. */
export function hasRejectedAncestorOrSelf(rel: string, rejected: ReadonlySet<string>): boolean {
  if (rejected.size === 0) {
    return false
  }
  for (let cur = rel; cur; cur = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '') {
    if (rejected.has(cur)) {
      return true
    }
  }
  return false
}

export async function inspectTarget(dir: string, rel: string, relRoot?: string) {
  if (!isValidRel(rel, relRoot)) {
    throw new paths.AntigravityProfilePathError(`Invalid bridge relative path: ${rel}`)
  }
  const target = bridge.joinRel(dir, rel)
  if (relRoot) {
    const rootDir = bridge.joinRel(dir, relRoot)
    if (target === rootDir || !isDescendantOrEqualExact(target, rootDir)) {
      throw new paths.AntigravityProfilePathError(`Bridge target escapes ${relRoot}: ${rel}`)
    }
  }
  await paths.assertContainedNonSymlinkPath(dir, dirname(target))
  const existing = await lstatIfPresent(target)
  return { target, existing, isRegular: Boolean(existing?.isFile() && !existing.isSymbolicLink()) }
}

export async function detachRootDirLinkIfPresent(
  ctx: Pick<TreeOpContext, 'dir' | 'relRoot' | 'extCtx'>,
  failClosedOnUnexpected: boolean
): Promise<boolean> {
  const rootDst = bridge.joinRel(ctx.dir, ctx.relRoot)
  await paths.assertContainedNonSymlinkPath(ctx.dir, dirname(rootDst))
  const entry = await lstatIfPresent(rootDst)
  if (!entry?.isSymbolicLink()) {
    return !entry || entry.isDirectory()
  }
  if (await isExternalLinkTarget(rootDst, ctx.extCtx, ctx.relRoot)) {
    await removeDirectoryLink(rootDst)
    return true
  }
  if (failClosedOnUnexpected) {
    throw new paths.AntigravityProfilePathError(`Unexpected symlink at bridge root: ${rootDst}`)
  }
  return false
}

export async function detachObsoleteAncestors(
  ctx: Pick<TreeOpContext, 'dir' | 'relRoot' | 'manifest' | 'extCtx'>,
  relPath: string,
  onOwnedFile?: (ancRel: string) => Promise<void>
) {
  const parts = relPath.split('/')
  for (let i = ctx.relRoot.split('/').length + 1; i < parts.length; i += 1) {
    const ancRel = parts.slice(0, i).join('/')
    const ancPath = bridge.joinRel(ctx.dir, ancRel)
    const entry = await lstatIfPresent(ancPath)
    if (!entry) {
      break
    }
    if (entry.isSymbolicLink()) {
      if (await isExternalLinkTarget(ancPath, ctx.extCtx, ancRel)) {
        await removeDirectoryLink(ancPath)
        delete ctx.manifest[ancRel]
      }
      break
    }
    if (onOwnedFile && entry.isFile() && isOwnedHash(ctx.manifest[ancRel])) {
      await onOwnedFile(ancRel)
      break
    }
  }
}

export async function detachManagedLink(ctx: TreeOpContext, rel: string) {
  if (!isCanonicalSubtreeRelPath(rel, ctx.relRoot)) {
    return
  }
  const { target, existing } = await inspectTarget(ctx.dir, rel, ctx.relRoot)
  const id = fileIdentity(existing)
  if (
    existing?.isSymbolicLink() &&
    !(id && ctx.seenIds?.has(id)) &&
    (await isExternalLinkTarget(target, ctx.extCtx, rel))
  ) {
    await removeDirectoryLink(target)
  }
  if (ctx.manifest[rel] === MANIFEST_LINK_VALUE) {
    delete ctx.manifest[rel]
  }
}

export async function revalidateUnseenPosixLink(
  ctx: TreeOpContext & { extCtx: ExternalBridgeContext },
  rel: string
) {
  const { target, existing } = await inspectTarget(ctx.dir, rel, ctx.relRoot)
  const id = fileIdentity(existing)
  if (
    !existing?.isSymbolicLink() ||
    (id && ctx.seenIds?.has(id)) ||
    !(await isExternalLinkTarget(target, ctx.extCtx, rel))
  ) {
    delete ctx.manifest[rel]
    return
  }
  const check = await bridge.validateExternalTarget(ctx.extCtx.geminiRoot, target, 'file')
  if (check.status === 'rejected' || check.status === 'absent') {
    if (check.status === 'rejected') {
      ctx.warnings?.push(check.reason)
    }
    await removeDirectoryLink(target)
    delete ctx.manifest[rel]
  }
}

async function statManifest(profileDir: string) {
  const p = join(profileDir, bridge.BRIDGE_MANIFEST_FILE)
  await paths.assertContainedNonSymlinkPath(profileDir, p)
  const entry = await lstatIfPresent(p)
  return { p, entry, isRegular: Boolean(entry?.isFile() && !entry.isSymbolicLink()) }
}

const unreadable = (reason: string): LoadedBridgeManifest => ({
  status: 'unreadable',
  manifest: {},
  writable: false,
  reason
})

/** Loads the bridge manifest, distinguishing definitive absence from unreadable/corrupt/oversized state. */
export async function loadBridgeManifest(profileDir: string): Promise<LoadedBridgeManifest> {
  try {
    const { p, entry, isRegular } = await statManifest(profileDir)
    if (!entry) {
      return { status: 'absent', manifest: {}, writable: true }
    }
    if (!isRegular) {
      return unreadable(`Bridge manifest is not a regular file: ${p}`)
    }
    const obj: unknown = JSON.parse(
      (await paths.readRegularNoFollowBounded(p, BRIDGE_MANIFEST_MAX_BYTES)).toString('utf8')
    )
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return unreadable(`Bridge manifest is not a JSON object: ${p}`)
    }
    const entries = Object.entries(obj).filter(
      (e): e is [string, string] => isCanonicalBridgeRelPath(e[0]) && isValidValue(e[1])
    )
    return { status: 'ok', manifest: Object.fromEntries(entries), writable: true }
  } catch (error) {
    return isDefinitiveAbsence(error)
      ? { status: 'absent', manifest: {}, writable: true }
      : unreadable(bridge.errorMessage(error))
  }
}

/** Saves a compact bridge manifest within the matching reloadable size cap. */
export async function saveBridgeManifest(profileDir: string, manifest: BridgeManifest) {
  const { p, entry, isRegular } = await statManifest(profileDir)
  if (entry && !isRegular) {
    throw new paths.AntigravityProfilePathError(`Bridge manifest is not a regular file: ${p}`)
  }
  const payload = Buffer.from(JSON.stringify(manifest), 'utf8')
  if (payload.length > BRIDGE_MANIFEST_MAX_BYTES) {
    throw new BridgeManifestError(
      `Bridge manifest exceeds ${BRIDGE_MANIFEST_MAX_BYTES} byte limit (${payload.length} bytes)`
    )
  }
  await paths.writeDurableFile(p, payload, 0o600)
}
