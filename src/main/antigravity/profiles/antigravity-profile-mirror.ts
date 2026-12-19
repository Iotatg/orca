import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import * as fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { lstatIfPresent, removeDirectoryLink } from '../../filesystem/merged-directory-link'
import { ANTIGRAVITY_SETTINGS_MAX_BYTES } from '../antigravity-cli-settings'
import * as bridge from './antigravity-profile-bridge'
import * as mf from './antigravity-profile-manifest'
import * as paths from './antigravity-profile-paths'
import type { ScannedMirrorDir } from './antigravity-profile-scan'

export * from './antigravity-profile-manifest'
export * from './antigravity-profile-scan'

export type CopyOptions = {
  relRoot?: string
  extCtx?: mf.ExternalBridgeContext
  manifestLowerMap?: Map<string, string[]>
  seenIdentities?: ReadonlySet<string>
}

const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const readRegular = (p: string) =>
  paths.readRegularNoFollowBounded(p, ANTIGRAVITY_SETTINGS_MAX_BYTES).catch(() => null)
const isReadOnly = (mode: number) => (mode & 0o222) === 0
const isReadOnlyStat = (info: Pick<BigIntStats, 'mode'>) => (Number(info.mode) & 0o222) === 0
const matchesMode = (info: Pick<BigIntStats, 'mode'>, mode: number): boolean =>
  process.platform === 'win32'
    ? isReadOnlyStat(info) === isReadOnly(mode)
    : Number(info.mode & 0o777n) === mode
const makeWritable = (target: string, info: Pick<BigIntStats, 'mode'>) =>
  isReadOnlyStat(info) ? fs.chmod(target, 0o600) : Promise.resolve()
const recordIdentity = async (dir: string, rel: string, seenIds: Set<string>) => {
  const id = mf.fileIdentity(await lstatIfPresent(bridge.joinRel(dir, rel)).catch(() => undefined))
  if (id) {
    seenIds.add(id)
  }
}

/** Detaches a copy-destination symlink targeting `~/.gemini`; fails closed on unexpected symlinks. */
export async function sanitizeCopyDestination(
  dir: string,
  rel: string,
  manifest: mf.BridgeManifest,
  options?: Pick<CopyOptions, 'relRoot' | 'extCtx'>
) {
  const { target, existing, isRegular } = await mf.inspectTarget(dir, rel, options?.relRoot)
  if (!existing?.isSymbolicLink()) {
    return { target, existing, isRegular }
  }
  if (await mf.isExternalLinkTarget(target, options?.extCtx, rel)) {
    await removeDirectoryLink(target)
    if (manifest[rel] === mf.MANIFEST_LINK_VALUE) {
      delete manifest[rel]
    }
    return { target, existing: undefined, isRegular: false }
  }
  throw new paths.AntigravityProfilePathError(`Unexpected symlink at copy destination: ${target}`)
}

/** Writes a managed copy inside `profileDir`, detaching external links and preserving private edits. */
export async function writeManagedCopy(
  dir: string,
  rel: string,
  bytes: Buffer,
  mode: number,
  manifest: mf.BridgeManifest,
  options?: CopyOptions
) {
  if (!mf.isValidRel(rel, options?.relRoot)) {
    return
  }
  const { target, existing, isRegular } = await sanitizeCopyDestination(dir, rel, manifest, options)
  if (existing) {
    if (!isRegular) {
      throw new paths.AntigravityProfilePathError(`Non-regular copy destination: ${target}`)
    }
    const existingId = mf.fileIdentity(existing)
    if (!mf.isOwnedHash(manifest[rel]) && existingId) {
      for (const alias of options?.manifestLowerMap?.get(rel.toLowerCase()) ?? []) {
        if (
          alias !== rel &&
          mf.isOwnedHash(manifest[alias]) &&
          mf.fileIdentity(await lstatIfPresent(bridge.joinRel(dir, alias))) === existingId
        ) {
          manifest[rel] = manifest[alias]
          delete manifest[alias]
          break
        }
      }
    }
    const cur = mf.isOwnedHash(manifest[rel]) ? await readRegular(target) : null
    if (!cur || sha256Hex(cur) !== manifest[rel]) {
      return
    }
    if (cur.equals(bytes)) {
      if (!matchesMode(existing, mode)) {
        await fs.chmod(target, mode)
      }
      return
    }
    await makeWritable(target, existing)
  }
  await paths.mkdirPrivate(dirname(target))
  const writeMode = isReadOnly(mode) && process.platform === 'win32' ? 0o600 : mode
  await paths.writeDurableFile(target, bytes, writeMode)
  if (isReadOnly(mode)) {
    await fs.chmod(target, mode)
  }
  manifest[rel] = sha256Hex(bytes)
}

/** Removes a managed copy ONLY if Orca owns its key, bytes match, and it is not a live case alias. */
export async function removeOwnedCopyIfUnmodified(
  dir: string,
  rel: string,
  manifest: mf.BridgeManifest,
  options?: Pick<CopyOptions, 'relRoot' | 'extCtx' | 'seenIdentities'>
) {
  if (!mf.isValidRel(rel, options?.relRoot)) {
    return
  }
  const { target, existing, isRegular } = await sanitizeCopyDestination(dir, rel, manifest, options)
  const expectedHash = manifest[rel]
  if (!mf.isOwnedHash(expectedHash)) {
    return
  }
  const id = mf.fileIdentity(existing)
  if (!existing || (id && options?.seenIdentities?.has(id))) {
    delete manifest[rel]
    return
  }
  const cur = isRegular ? await readRegular(target) : null
  if (cur && sha256Hex(cur) === expectedHash) {
    await makeWritable(target, existing)
    await fs.rm(target, { force: true })
    delete manifest[rel]
  }
}

/** Applies a scanned Windows mirror with per-entry error isolation and case-alias protection. */
export async function applyScannedMirrorDir(
  dir: string,
  relRoot: string,
  scanned: ScannedMirrorDir,
  manifest: mf.BridgeManifest,
  extCtx?: mf.ExternalBridgeContext,
  warnings: string[] = []
) {
  const [seen, seenIds, lowerMap] = [
    new Set<string>(),
    new Set<string>(),
    new Map<string, string[]>()
  ]
  const ctx: mf.TreeOpContext = { dir, relRoot, manifest, extCtx, seenIds, warnings }
  if (scanned.status === 'error' || !(await mf.detachRootDirLinkIfPresent(ctx, true))) {
    return
  }
  for (const k of Object.keys(manifest)) {
    if (mf.isCanonicalSubtreeRelPath(k, relRoot) && mf.isOwnedHash(manifest[k])) {
      lowerMap.set(k.toLowerCase(), [...(lowerMap.get(k.toLowerCase()) ?? []), k])
    }
  }
  let fatalPath: paths.AntigravityProfilePathError | null = null
  const run = (fn: () => Promise<void>) =>
    fn().catch((e: unknown) => {
      if (e instanceof paths.AntigravityProfilePathError) {
        fatalPath ??= e
      }
      warnings.push(bridge.errorMessage(e))
    })
  const opts = { relRoot, extCtx, manifestLowerMap: lowerMap }
  for (const { relPath, bytes } of scanned.files) {
    if (bytes && mf.isCanonicalSubtreeRelPath(relPath, relRoot)) {
      await run(async () => {
        await mf.detachObsoleteAncestors(ctx, relPath, (a) =>
          removeOwnedCopyIfUnmodified(dir, a, manifest, { relRoot, extCtx })
        )
        await writeManagedCopy(dir, relPath, bytes, 0o600, manifest, opts)
        seen.add(relPath)
        await recordIdentity(dir, relPath, seenIds)
      })
    }
  }
  if (scanned.status !== 'ok' || scanned.complete) {
    for (const rel of Object.keys(manifest)) {
      if (
        mf.isCanonicalSubtreeRelPath(rel, relRoot) &&
        !seen.has(rel) &&
        !scanned.skipped.has(rel)
      ) {
        await run(() =>
          manifest[rel] === mf.MANIFEST_LINK_VALUE && extCtx
            ? mf.detachManagedLink(ctx, rel)
            : removeOwnedCopyIfUnmodified(dir, rel, manifest, {
                relRoot,
                extCtx,
                seenIdentities: seenIds
              })
        )
      }
    }
  }
  if (fatalPath) {
    throw fatalPath
  }
}

/** Applies a filtered POSIX per-file symlink tree with O(M * depth) rejection cleanup and live revalidation. */
export async function applyScannedPosixLinkDir(
  dir: string,
  relRoot: string,
  scanned: ScannedMirrorDir,
  manifest: mf.BridgeManifest,
  extCtx: mf.ExternalBridgeContext,
  warnings: string[] = []
) {
  const [seen, seenIds] = [new Set<string>(), new Set<string>()]
  const ctx = { dir, relRoot, manifest, extCtx, seenIds, warnings }
  const run = (fn: () => Promise<void>) =>
    fn().catch((e: unknown) => void warnings.push(bridge.errorMessage(e)))
  if (scanned.status !== 'error') {
    if (!(await mf.detachRootDirLinkIfPresent(ctx, false))) {
      warnings.push(`Refusing non-directory bridge root: ${bridge.joinRel(dir, relRoot)}`)
      return
    }
    for (const { relPath, srcPath, realPath } of scanned.files) {
      if (mf.isCanonicalSubtreeRelPath(relPath, relRoot)) {
        await run(async () => {
          await mf.detachObsoleteAncestors(ctx, relPath)
          const res = await bridge.ensurePosixFileLink({
            profileDir: dir,
            targetPath: bridge.joinRel(dir, relPath),
            sourcePath: srcPath,
            geminiRoot: extCtx.geminiRoot,
            platform: extCtx.platform,
            expectedRealPath: realPath,
            owned: manifest[relPath] === mf.MANIFEST_LINK_VALUE
          })
          if (res.status === 'linked' || res.status === 'preserved' || res.status === 'error') {
            if (res.status === 'linked') {
              manifest[relPath] = mf.MANIFEST_LINK_VALUE
            } else if (res.status === 'error') {
              warnings.push(bridge.errorMessage(res.error))
            }
            seen.add(relPath)
            await recordIdentity(dir, relPath, seenIds)
          } else {
            if (res.status === 'rejected') {
              warnings.push(res.reason)
            }
            delete manifest[relPath]
          }
        })
      }
    }
    for (const rel of scanned.rejected) {
      await run(() => mf.detachManagedLink(ctx, rel))
    }
  }
  const pruneAll = scanned.status === 'absent' || scanned.status === 'rejected' || scanned.complete
  for (const rel of Object.keys(manifest)) {
    if (manifest[rel] === mf.MANIFEST_LINK_VALUE && mf.isCanonicalSubtreeRelPath(rel, relRoot)) {
      await run(() =>
        mf.hasRejectedAncestorOrSelf(rel, scanned.rejected) ||
        (!seen.has(rel) && scanned.status !== 'error' && pruneAll && !scanned.skipped.has(rel))
          ? mf.detachManagedLink(ctx, rel)
          : !seen.has(rel)
            ? mf.revalidateUnseenPosixLink(ctx, rel)
            : Promise.resolve()
      )
    }
  }
}
