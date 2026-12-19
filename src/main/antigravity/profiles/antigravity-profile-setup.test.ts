import { createHash } from 'node:crypto'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { credential } from '../native-account-test-fixtures'
import * as bridge from './antigravity-profile-bridge'
import {
  applyScannedMirrorDir,
  applyScannedPosixLinkDir,
  BRIDGE_MANIFEST_MAX_BYTES,
  BridgeManifestError,
  loadBridgeManifest,
  saveBridgeManifest
} from './antigravity-profile-mirror'
import { AntigravityProfilePathError } from './antigravity-profile-paths'
import {
  completeManagedProfileUnifiedFlag,
  prepareAntigravityProfile,
  scanExternalAntigravityBridgeSources,
  seedManagedProfileCredential
} from './antigravity-profile-setup'

const dirs: string[] = []
const makeTemp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-profile-setup-'))
  dirs.push(dir)
  return dir
}
const unifiedCred = (sub: string) =>
  JSON.stringify({ ...JSON.parse(credential(sub)), unified: true })
const expectAbsent = (p: string) => expect(lstat(p)).rejects.toMatchObject({ code: 'ENOENT' })

async function snapshotTree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (cur: string, rel: string) => {
    for (const name of (await readdir(cur).catch(() => [])).sort()) {
      const [full, key] = [join(cur, name), rel ? `${rel}/${name}` : name]
      const info = await lstat(full)
      if (info.isSymbolicLink()) {
        out[key] = 'symlink'
      } else if (info.isDirectory()) {
        out[key] = 'dir'
        await walk(full, key)
      } else {
        out[key] = `file:${info.size}:${await readFile(full, 'utf8')}`
      }
    }
  }
  await walk(dir, '')
  return out
}

class CountingSet<T> extends Set<T> {
  hasCalls = 0
  override has(value: T): boolean {
    this.hasCalls += 1
    return super.has(value)
  }
}

const makeEnv = async () => {
  const root = await makeTemp()
  const [userDataDir, userHome] = [join(root, 'user-data'), join(root, 'home')]
  const extGemini = join(userHome, '.gemini')
  const extApp = join(extGemini, 'antigravity-cli')
  const prep = (
    accountId: string,
    platform: NodeJS.Platform,
    extra?: Omit<
      Parameters<typeof prepareAntigravityProfile>[0],
      'userDataDir' | 'accountId' | 'userHome' | 'platform'
    >
  ) => prepareAntigravityProfile({ userDataDir, accountId, userHome, platform, ...extra })
  return { root, userDataDir, userHome, extGemini, extApp, prep }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('antigravity-profile-setup and mirror', () => {
  it.skipIf(process.platform === 'win32')(
    'bridges POSIX config/skills/hooks/history with zero external writes and enforces Windows read-only hooks + private edit preservation',
    async () => {
      const { userDataDir, userHome, extGemini, extApp, prep } = await makeEnv()
      for (const rel of [
        'config/skills/demo',
        'config/rules',
        'skills/s1',
        'antigravity-cli/skills/a1',
        'antigravity-cli/conversations',
        'antigravity-cli/brain',
        'antigravity-cli/cache'
      ]) {
        await mkdir(join(extGemini, ...rel.split('/')), { recursive: true })
      }
      await writeFile(join(extGemini, 'config', 'skills', 'demo', 'SKILL.md'), '# skill')
      await writeFile(join(extGemini, 'GEMINI.md'), '# rules')
      await writeFile(join(extGemini, 'config', 'hooks.json'), '{"hooks":[1]}')
      await writeFile(join(extApp, 'settings.json'), '{"theme":"dark"}')
      await writeFile(join(extApp, 'installation_id'), 'inst-123')
      await writeFile(join(extApp, 'antigravity-oauth-token'), credential('external'), {
        mode: 0o600
      })
      await writeFile(join(extApp, '.cli-server.json'), '{"port":1}')
      await writeFile(join(extApp, 'conversations', 'c1.json'), '{}')

      const pPre = join(userDataDir, 'antigravity-profiles', 'acct-posix', 'antigravity-cli')
      await mkdir(join(pPre, 'brain'), { recursive: true })
      await mkdir(join(pPre, 'conversations'), { recursive: true })
      await writeFile(join(pPre, 'conversations', 'keep.json'), '{"local":true}')

      const beforeExt = await snapshotTree(extGemini)
      const posix = await prep('acct-posix', 'linux')
      const seeded = await seedManagedProfileCredential({
        userDataDir,
        accountId: 'acct-posix',
        credentials: unifiedCred('managed-1'),
        userHome
      })
      await rm(join(seeded.appDataDir, 'antigravity-oauth-token-unified-session'))
      await completeManagedProfileUnifiedFlag({ userDataDir, accountId: 'acct-posix', userHome })

      expect(posix.warnings).toEqual([])
      expect((await lstat(join(posix.profileDir, 'config', 'skills'))).isSymbolicLink()).toBe(false)
      expect((await lstat(join(posix.profileDir, 'GEMINI.md'))).isSymbolicLink()).toBe(true)
      expect(
        (
          await lstat(join(posix.profileDir, 'config', 'skills', 'demo', 'SKILL.md'))
        ).isSymbolicLink()
      ).toBe(true)
      expect((await lstat(join(posix.appDataDir, 'brain'))).isSymbolicLink()).toBe(true)
      expect((await lstat(join(posix.appDataDir, 'conversations'))).isSymbolicLink()).toBe(false)
      expect((await lstat(join(posix.profileDir, 'config', 'hooks.json'))).mode & 0o777).toBe(0o400)
      expect((await lstat(join(posix.appDataDir, 'installation_id'))).mode & 0o777).toBe(0o400)
      await expectAbsent(join(posix.appDataDir, '.cli-server.json'))
      await expectAbsent(join(posix.appDataDir, 'cache'))
      expect(await snapshotTree(extGemini)).toEqual(beforeExt)

      const win1 = await prep('acct-win', 'win32')
      const winHooks = join(win1.profileDir, 'config', 'hooks.json')
      const winSkill = join(win1.profileDir, 'config', 'skills', 'demo', 'SKILL.md')
      expect((await lstat(winHooks)).isSymbolicLink()).toBe(false)
      expect((await lstat(winHooks)).mode & 0o777).toBe(0o444)
      expect(await readFile(winHooks, 'utf8')).toBe('{"hooks":[1]}')

      await writeFile(winSkill, 'user-edited-skill')
      await writeFile(join(extGemini, 'config', 'skills', 'demo', 'SKILL.md'), '# skill-v2')
      await writeFile(join(extGemini, 'config', 'hooks.json'), '{"hooks":[2]}')
      await prep('acct-win', 'win32')
      expect(await readFile(winHooks, 'utf8')).toBe('{"hooks":[2]}')
      expect((await lstat(winHooks)).mode & 0o777).toBe(0o444)
      expect(await readFile(winSkill, 'utf8')).toBe('user-edited-skill')

      await rm(join(extGemini, 'config', 'hooks.json'))
      await rm(join(extGemini, 'config', 'skills'), { recursive: true, force: true })
      await prep('acct-win', 'win32')
      await expectAbsent(winHooks)
      expect(await readFile(winSkill, 'utf8')).toBe('user-edited-skill')
    }
  )

  it.skipIf(process.platform === 'win32')(
    'detaches external copy-destination symlinks, fails closed on unexpected symlinks/parents, and revalidates reused scans',
    async () => {
      const { root, userDataDir, userHome, extGemini, extApp, prep } = await makeEnv()
      const outside = join(root, 'outside')
      await mkdir(join(extGemini, 'config'), { recursive: true })
      await mkdir(join(extApp, 'brain'), { recursive: true })
      await mkdir(outside, { recursive: true })
      await writeFile(join(extGemini, 'config', 'hooks.json'), '{"safe":true}')
      await writeFile(join(extGemini, 'GEMINI.md'), '# gemini')
      await writeFile(join(extApp, 'installation_id'), 'id-1')
      await writeFile(join(outside, 'secret.json'), '{"secret":true}')

      const pDir = join(userDataDir, 'antigravity-profiles', 'acct-symlink')
      await mkdir(join(pDir, 'config'), { recursive: true })
      await mkdir(join(pDir, 'antigravity-cli'), { recursive: true })
      await symlink(join(extGemini, 'config', 'hooks.json'), join(pDir, 'config', 'hooks.json'))
      await symlink(
        join(extApp, 'installation_id'),
        join(pDir, 'antigravity-cli', 'installation_id')
      )

      await prep('acct-symlink', 'linux')
      expect((await lstat(join(pDir, 'config', 'hooks.json'))).isSymbolicLink()).toBe(false)
      expect(await readFile(join(pDir, 'config', 'hooks.json'), 'utf8')).toBe('{"safe":true}')
      expect((await lstat(join(pDir, 'antigravity-cli', 'installation_id'))).isSymbolicLink()).toBe(
        false
      )
      expect(await readFile(join(extGemini, 'config', 'hooks.json'), 'utf8')).toBe('{"safe":true}')

      await rm(join(pDir, 'config', 'hooks.json'))
      await symlink(join(extGemini, 'config', 'hooks.json'), join(pDir, 'config', 'hooks.json'))
      await rm(join(extGemini, 'config', 'hooks.json'))
      await prep('acct-symlink', 'linux')
      await expectAbsent(join(pDir, 'config', 'hooks.json'))

      await symlink(join(outside, 'secret.json'), join(pDir, 'config', 'hooks.json'))
      await expect(prep('acct-symlink', 'linux')).rejects.toThrow(AntigravityProfilePathError)
      expect(await readFile(join(outside, 'secret.json'), 'utf8')).toBe('{"secret":true}')

      const parentBad = join(userDataDir, 'antigravity-profiles', 'acct-parent-link')
      await mkdir(parentBad, { recursive: true })
      await symlink(outside, join(parentBad, 'config'), 'dir')
      await expect(prep('acct-parent-link', 'linux')).rejects.toThrow(AntigravityProfilePathError)

      const reusedScan = await scanExternalAntigravityBridgeSources(userHome, 'linux')
      await rm(join(extGemini, 'GEMINI.md'))
      await symlink(join(outside, 'secret.json'), join(extGemini, 'GEMINI.md'))
      await rm(join(extApp, 'brain'), { recursive: true, force: true })
      await symlink(outside, join(extApp, 'brain'), 'dir')
      const res = await prep('acct-reused', 'linux', { externalBridge: reusedScan })
      await expectAbsent(join(res.profileDir, 'GEMINI.md'))
      await expectAbsent(join(res.appDataDir, 'brain'))
      expect(res.warnings.length).toBeGreaterThanOrEqual(2)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'revalidates unseen links on incomplete walks, detaches obsolete parent file links, and isolates per-entry errors',
    async () => {
      const { root, extGemini, extApp, prep } = await makeEnv()
      const outside = join(root, 'outside')
      await mkdir(join(extGemini, 'config', 'rules'), { recursive: true })
      await mkdir(join(extGemini, 'skills', 'demo'), { recursive: true })
      await mkdir(extApp, { recursive: true })
      await mkdir(outside, { recursive: true })
      await writeFile(join(extApp, 'antigravity-oauth-token'), credential('tok'), { mode: 0o600 })
      await writeFile(join(outside, 'ext.txt'), 'outside')
      await writeFile(join(extGemini, 'config', 'rules', 'r1.md'), 'r1')
      await writeFile(join(extGemini, 'config', 'rules', 'r2.md'), 'r2')
      await writeFile(join(extGemini, 'skills', 'demo', 'keep.md'), 'keep')
      await writeFile(join(extGemini, 'skills', 'demo', 'evil.md'), 'ok-v1')
      await writeFile(join(extGemini, 'skills', 'morph'), 'was-a-file')

      const first = await prep('acct-walk', 'linux')
      expect(
        (await lstat(join(first.profileDir, 'skills', 'demo', 'evil.md'))).isSymbolicLink()
      ).toBe(true)
      expect((await lstat(join(first.profileDir, 'skills', 'morph'))).isSymbolicLink()).toBe(true)

      await rm(join(extGemini, 'skills', 'demo', 'evil.md'))
      await symlink(
        join(extApp, 'antigravity-oauth-token'),
        join(extGemini, 'skills', 'demo', 'evil.md')
      )
      const incomplete = await prep('acct-walk', 'linux', { mirrorLimits: { maxEntries: 2 } })
      expect(incomplete.mirrorBudget.exhausted).toBe(true)
      await expectAbsent(join(first.profileDir, 'skills', 'demo', 'evil.md'))
      expect(
        (await lstat(join(first.profileDir, 'skills', 'demo', 'keep.md'))).isSymbolicLink()
      ).toBe(true)
      expect(incomplete.warnings.length).toBeGreaterThan(0)

      await rm(join(extGemini, 'skills', 'morph'))
      await mkdir(join(extGemini, 'skills', 'morph'), { recursive: true })
      await writeFile(join(extGemini, 'skills', 'morph', 'SKILL.md'), 'now-a-dir')
      await writeFile(join(extGemini, 'skills', 'morph', 'secret.sqlite'), 'nope')
      await prep('acct-walk', 'linux')
      expect((await lstat(join(first.profileDir, 'skills', 'morph'))).isSymbolicLink()).toBe(false)
      expect(await readFile(join(first.profileDir, 'skills', 'morph', 'SKILL.md'), 'utf8')).toBe(
        'now-a-dir'
      )
      await expectAbsent(join(first.profileDir, 'skills', 'morph', 'secret.sqlite'))

      await mkdir(join(extGemini, 'skills', 'aaa-bad'), { recursive: true })
      await mkdir(join(extGemini, 'skills', 'zzz-rej'), { recursive: true })
      await writeFile(join(extGemini, 'skills', 'aaa-bad', 'one.md'), 'one')
      await writeFile(join(extGemini, 'skills', 'zzz-rej', 'two.md'), 'two')
      await prep('acct-walk', 'linux')
      await rm(join(first.profileDir, 'skills', 'aaa-bad'), { recursive: true, force: true })
      await symlink(outside, join(first.profileDir, 'skills', 'aaa-bad'), 'dir')
      await rm(join(extGemini, 'skills', 'zzz-rej', 'two.md'))
      await symlink(join(outside, 'ext.txt'), join(extGemini, 'skills', 'zzz-rej', 'two.md'))
      const iso = await prep('acct-walk', 'linux')
      expect(iso.warnings.length).toBeGreaterThan(0)
      await expectAbsent(join(first.profileDir, 'skills', 'zzz-rej', 'two.md'))
      await expectAbsent(join(outside, 'one.md'))
    }
  )

  it.skipIf(process.platform === 'win32')(
    'preserves physical file/link on case-only rename while still pruning distinct case-sensitive siblings',
    async () => {
      const { extGemini, prep } = await makeEnv()
      await mkdir(join(extGemini, 'skills'), { recursive: true })
      await writeFile(join(extGemini, 'skills', 'Demo.md'), 'v1')
      await writeFile(join(extGemini, 'skills', 'Upper.md'), 'upper-distinct')
      await writeFile(join(extGemini, 'skills', 'upper.md'), 'lower-distinct')

      const win = await prep('case-win', 'win32')
      const posix = await prep('case-posix', 'linux')

      await link(
        join(win.profileDir, 'skills', 'Demo.md'),
        join(win.profileDir, 'skills', 'demo.md')
      )
      await rm(join(extGemini, 'skills', 'Demo.md'))
      await writeFile(join(extGemini, 'skills', 'demo.md'), 'v2')
      await rm(join(extGemini, 'skills', 'Upper.md'))

      await rm(join(posix.profileDir, 'skills', 'Demo.md'))
      await symlink(
        join(extGemini, 'skills', 'demo.md'),
        join(posix.profileDir, 'skills', 'Demo.md')
      )
      await link(
        join(posix.profileDir, 'skills', 'Demo.md'),
        join(posix.profileDir, 'skills', 'demo.md')
      )

      await prep('case-win', 'win32')
      await prep('case-posix', 'linux')

      expect(await readFile(join(win.profileDir, 'skills', 'demo.md'), 'utf8')).toBe('v2')
      expect((await lstat(join(win.profileDir, 'skills', 'Demo.md'))).isFile()).toBe(true)
      await expectAbsent(join(win.profileDir, 'skills', 'Upper.md'))
      expect(await readFile(join(win.profileDir, 'skills', 'upper.md'), 'utf8')).toBe(
        'lower-distinct'
      )
      const winMf = await loadBridgeManifest(win.profileDir)
      expect(winMf.status).toBe('ok')
      expect(winMf.manifest['skills/Demo.md']).toBeUndefined()
      expect(winMf.manifest['skills/demo.md']).toBeDefined()

      expect((await lstat(join(posix.profileDir, 'skills', 'demo.md'))).isSymbolicLink()).toBe(true)
      expect((await lstat(join(posix.profileDir, 'skills', 'Demo.md'))).isSymbolicLink()).toBe(true)
      await expectAbsent(join(posix.profileDir, 'skills', 'Upper.md'))
      const posixMf = await loadBridgeManifest(posix.profileDir)
      expect(posixMf.manifest['skills/Demo.md']).toBeUndefined()
      expect(posixMf.manifest['skills/demo.md']).toBe('symlink')
    }
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'distinguishes unreadable manifests from ENOENT, enforces 1 MiB reloadable cap, preserves personal symlinks, and survives EACCES',
    async () => {
      const { root, userDataDir, userHome, extGemini, extApp, prep } = await makeEnv()
      const personal = join(root, 'personal')
      await mkdir(join(extGemini, 'config', 'skills', 'demo'), { recursive: true })
      await mkdir(extApp, { recursive: true })
      await mkdir(personal, { recursive: true })
      await writeFile(join(extGemini, 'config', 'hooks.json'), '{"v":1}')
      await writeFile(join(extGemini, 'config', 'skills', 'demo', 'SKILL.md'), 'skill-1')
      await writeFile(join(personal, 'mine.md'), 'personal-skill')

      const p = await prep('acct-mf', 'linux')
      const mfPath = join(p.profileDir, bridge.BRIDGE_MANIFEST_FILE)
      const beforeMf = await readFile(mfPath, 'utf8')

      await writeFile(join(extApp, 'installation_id'), 'new-inst')
      await chmod(mfPath, 0o000)
      try {
        expect((await prep('acct-mf', 'linux')).warnings.length).toBeGreaterThan(0)
      } finally {
        await chmod(mfPath, 0o600)
      }
      expect(await readFile(mfPath, 'utf8')).toBe(beforeMf)

      await writeFile(join(extGemini, 'config', 'hooks.json'), '{"v":2}')
      await prep('acct-mf', 'linux')
      expect(await readFile(join(p.profileDir, 'config', 'hooks.json'), 'utf8')).toBe('{"v":2}')

      const skillLink = join(p.profileDir, 'config', 'skills', 'demo', 'SKILL.md')
      await rm(skillLink)
      await symlink(join(personal, 'mine.md'), skillLink)
      await rm(join(extGemini, 'config', 'skills', 'demo', 'SKILL.md'))
      await prep('acct-mf', 'linux')
      expect(await readlink(skillLink)).toBe(join(personal, 'mine.md'))

      const longSegs = Array.from({ length: 5 }, (_, i) => `${'a'.repeat(205)}-${i}`).join('/')
      const bigManifest: Record<string, string> = {}
      for (let i = 0; i < 500; i += 1) {
        bigManifest[`skills/${longSegs}/f-${i}.md`] = 'symlink'
      }
      const bigBytes = Buffer.byteLength(JSON.stringify(bigManifest), 'utf8')
      expect(bigBytes).toBeGreaterThan(512 * 1024)
      expect(bigBytes).toBeLessThan(BRIDGE_MANIFEST_MAX_BYTES)
      await saveBridgeManifest(p.profileDir, bigManifest)
      const reloaded = await loadBridgeManifest(p.profileDir)
      expect(reloaded.status).toBe('ok')
      expect(Object.keys(reloaded.manifest)).toHaveLength(500)

      if (process.platform === 'linux') {
        const longDir = join(extGemini, 'skills', ...longSegs.split('/'))
        await mkdir(longDir, { recursive: true })
        await Promise.all(
          Array.from({ length: 500 }, (_, i) => writeFile(join(longDir, `f-${i}.md`), 'x'))
        )
        const pLong = await prep('acct-long-mf', 'linux')
        const longMf = join(pLong.profileDir, bridge.BRIDGE_MANIFEST_FILE)
        const beforeStat = await stat(longMf)
        expect(beforeStat.size).toBeGreaterThan(512 * 1024)
        await prep('acct-long-mf', 'linux')
        const afterStat = await stat(longMf)
        expect(afterStat.ino).toBe(beforeStat.ino)
        expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
      }

      const overCap: Record<string, string> = { ...bigManifest }
      for (let i = 500; i < 1100; i += 1) {
        overCap[`skills/${longSegs}/f-${i}.md`] = 'symlink'
      }
      await expect(saveBridgeManifest(p.profileDir, overCap)).rejects.toThrow(BridgeManifestError)

      await writeFile(mfPath, '{corrupt')
      expect((await loadBridgeManifest(p.profileDir)).status).toBe('unreadable')
      await prep('acct-mf', 'linux')
      expect(await readFile(mfPath, 'utf8')).toBe('{corrupt')

      const decoy = join(root, 'decoy.json')
      await writeFile(decoy, '{}')
      await rm(mfPath)
      await symlink(decoy, mfPath)
      expect((await loadBridgeManifest(p.profileDir)).status).toBe('unreadable')
      await expect(saveBridgeManifest(p.profileDir, {})).rejects.toThrow(
        AntigravityProfilePathError
      )
      await rm(mfPath)

      const seeded = await seedManagedProfileCredential({
        userDataDir,
        accountId: 'acct-mf',
        credentials: unifiedCred('u-guard'),
        userHome
      })
      const emptyHash = createHash('sha256').update(Buffer.alloc(0)).digest('hex')
      await applyScannedMirrorDir(
        p.profileDir,
        'skills',
        {
          status: 'absent',
          files: [],
          skipped: new Set(),
          rejected: new Set(),
          complete: true,
          warnings: []
        },
        { 'skills/../antigravity-cli/antigravity-oauth-token-unified-session': emptyHash }
      )
      expect(
        (await lstat(join(seeded.appDataDir, 'antigravity-oauth-token-unified-session'))).isFile()
      ).toBe(true)

      await chmod(extGemini, 0o000)
      try {
        expect((await prep('acct-mf', 'linux')).warnings.length).toBeGreaterThan(0)
        expect(await readFile(join(p.profileDir, 'config', 'hooks.json'), 'utf8')).toBe('{"v":2}')
      } finally {
        await chmod(extGemini, 0o700)
      }
    }
  )

  it.skipIf(process.platform === 'win32')(
    'scales POSIX rejection cleanup linearly O(M * depth) at N=50 vs N=500 with exact descendant removal and sibling safety',
    async () => {
      const measure = async (n: number) => {
        const root = await makeTemp()
        const [profileDir, extGemini] = [join(root, 'profile'), join(root, 'home', '.gemini')]
        for (const d of ['bad', 'bad2']) {
          await mkdir(join(profileDir, 'skills', d), { recursive: true })
          await mkdir(join(extGemini, 'skills', d), { recursive: true })
        }
        const manifest: Record<string, string> = {}
        const files: { relPath: string; srcPath: string; realPath: string }[] = []
        const rejected = new CountingSet<string>(['skills/bad'])

        const [badSrc, sibSrc] = [
          join(extGemini, 'skills', 'bad', 'a.md'),
          join(extGemini, 'skills', 'bad2', 'a.md')
        ]
        await writeFile(badSrc, 'bad')
        await writeFile(sibSrc, 'good')
        await symlink(badSrc, join(profileDir, 'skills', 'bad', 'a.md'))
        await symlink(sibSrc, join(profileDir, 'skills', 'bad2', 'a.md'))
        manifest['skills/bad/a.md'] = 'symlink'
        manifest['skills/bad2/a.md'] = 'symlink'
        files.push({
          relPath: 'skills/bad2/a.md',
          srcPath: sibSrc,
          realPath: await realpath(sibSrc)
        })

        for (let i = 0; i < n; i += 1) {
          const rel = `skills/g${i}.md`
          const src = join(extGemini, 'skills', `g${i}.md`)
          await writeFile(src, `ok-${i}`)
          await symlink(src, join(profileDir, 'skills', `g${i}.md`))
          manifest[rel] = 'symlink'
          files.push({ relPath: rel, srcPath: src, realPath: await realpath(src) })
          rejected.add(`skills/b${i}`)
        }
        const geminiRoot = await bridge.resolveExternalGeminiRoot(extGemini)
        await applyScannedPosixLinkDir(
          profileDir,
          'skills',
          { status: 'ok', files, skipped: new Set(), rejected, complete: false, warnings: [] },
          manifest,
          { userGemini: extGemini, geminiRoot, platform: 'linux' }
        )
        await expectAbsent(join(profileDir, 'skills', 'bad', 'a.md'))
        expect((await lstat(join(profileDir, 'skills', 'bad2', 'a.md'))).isSymbolicLink()).toBe(
          true
        )
        expect(manifest['skills/bad/a.md']).toBeUndefined()
        expect(manifest['skills/bad2/a.md']).toBe('symlink')
        return rejected.hasCalls
      }

      const calls50 = await measure(50)
      const calls500 = await measure(500)
      expect(calls50).toBeGreaterThan(0)
      expect(calls500).toBeLessThanOrEqual(calls50 * 12)
    }
  )

  it('serializes overlapping prepareAntigravityProfile calls on the same profile without losing manifest ownership', async () => {
    const { userHome, extGemini, extApp, prep } = await makeEnv()
    await mkdir(join(extGemini, 'config'), { recursive: true })
    await mkdir(extApp, { recursive: true })
    await writeFile(join(extGemini, 'config', 'hooks.json'), '{"v":1}')
    const scanA = await scanExternalAntigravityBridgeSources(userHome, 'win32')
    await writeFile(join(extApp, 'installation_id'), 'inst-concurrent')
    const scanB = await scanExternalAntigravityBridgeSources(userHome, 'win32')

    const [resA, resB] = await Promise.all([
      prep('acct-race', 'win32', { externalBridge: scanA }),
      prep('acct-race', 'win32', { externalBridge: scanB })
    ])
    expect(resA.warnings).toEqual([])
    expect(resB.warnings).toEqual([])
    const loaded = await loadBridgeManifest(resB.profileDir)
    expect(loaded.status).toBe('ok')
    expect(loaded.manifest['config/hooks.json']).toBeDefined()
    expect(loaded.manifest['antigravity-cli/installation_id']).toBeDefined()
  })
})
