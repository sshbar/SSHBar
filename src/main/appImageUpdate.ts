// Updating the Linux AppImage in place. Downloading each new version from the release page leaves the
// old AppImage next to it, so the app does it itself: fetch the new AppImage into the same folder,
// check it against the release's SHA256SUMS.txt, and put it where the old one was.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { RELEASES_REPO, parseVersion } from '../shared/updateCheck'

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

/** The file name the release workflow gives the AppImage. */
export function appImageAsset(version: string): string {
  return `SSHbar-${version}-x86_64.AppImage`
}

/** Path of the AppImage this process runs from (the AppImage runtime sets APPIMAGE), when it can update itself. */
export function runningAppImage(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, arch: string = process.arch): string | null {
  const p = env.APPIMAGE
  // only x86_64 AppImages are published
  return platform === 'linux' && arch === 'x64' && p && p.startsWith('/') ? p : null
}

/**
 * Where the new version goes: the old file's name with its version swapped
 * (SSHbar-1.0.1-x86_64.AppImage → SSHbar-1.1.0-x86_64.AppImage), or the same path when the
 * name has no version in it (say ~/Applications/sshbar.AppImage), so whatever starts it keeps working.
 */
export function updatedPath(current: string, oldVersion: string, newVersion: string): string {
  const esc = oldVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // whole versions only: 1.0.1 must not match inside 11.0.1 or 1.0.10
  const re = new RegExp(`(?<![0-9.])${esc}(?![0-9]|\\.[0-9])`)
  const name = basename(current)
  return re.test(name) ? join(dirname(current), name.replace(re, newVersion)) : current
}

/** The SHA-256 listed for `name` in a `sha256sum` output file. */
export function checksumFor(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim())
    if (m && m[2] === name) return m[1].toLowerCase()
  }
  return null
}

export interface AppImageUpdate {
  /** the running AppImage */
  current: string
  currentVersion: string
  /** version to install (from the update check) */
  version: string
  fetch: FetchFn
  /** called as the download goes; `total` is 0 when the size is unknown */
  onProgress?: (received: number, total: number) => void
  /** where to look for menu entries that start the old file (default ~/.local/share/applications) */
  launchersDir?: string
}

/** Download, check and install `version`; returns the path of the new AppImage. The running copy keeps working until restart. */
export async function installAppImageUpdate(o: AppImageUpdate): Promise<string> {
  if (!parseVersion(o.version)) throw new Error('Invalid version')
  const name = appImageAsset(o.version)
  const base = `https://github.com/${RELEASES_REPO}/releases/download/v${o.version}/`

  const sumsRes = await o.fetch(base + 'SHA256SUMS.txt', { signal: AbortSignal.timeout(30_000) })
  if (!sumsRes.ok) throw new Error(`Couldn't get the release's checksums (GitHub answered ${sumsRes.status})`)
  const expected = checksumFor(await sumsRes.text(), name)
  if (!expected) throw new Error(`The ${o.version} release has no ${name}`)

  // download into the same folder, so the final rename can't fail halfway or cross filesystems
  const dir = dirname(o.current)
  const part = join(dir, `.${name}.${randomBytes(6).toString('hex')}.download`)
  let fh: fs.FileHandle
  try {
    fh = await fs.open(part, 'wx', 0o755)
  } catch (e) {
    throw new Error(`Can't write to ${dir} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Download the new version from the release page instead.`)
  }
  const hash = createHash('sha256')
  try {
    const res = await o.fetch(base + name, {})
    if (!res.ok || !res.body) throw new Error(`Couldn't download ${name} (GitHub answered ${res.status})`)
    const total = Number(res.headers.get('content-length')) || 0
    let received = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      await fh.write(value)
      received += value.length
      o.onProgress?.(received, total)
    }
    await fh.close()
    if (hash.digest('hex') !== expected) throw new Error("The download doesn't match the release's checksum, so it wasn't installed. Try again later.")
    await fs.chmod(part, 0o755)
  } catch (e) {
    await fh.close().catch(() => undefined)
    await fs.rm(part, { force: true })
    throw e
  }

  const target = updatedPath(o.current, o.currentVersion, o.version)
  await fs.rename(part, target)
  if (target !== o.current) {
    // the running app keeps the old file open, so removing it is safe on Linux
    await fs.rm(o.current, { force: true })
    if (o.launchersDir) await repointLaunchers(o.launchersDir, o.current, target)
  }
  return target
}

/**
 * Start `appImage` once process `pid` (this app) has exited and released its single-instance lock.
 * Not app.relaunch(): its helper runs from the old AppImage's mount, which is gone once the old app quits.
 * The helper first closes every file it inherited from this app (Chromium leaves many open across exec):
 * otherwise the new version would hold the old AppImage's mount, its databases' locks and its sockets.
 * Gives up after a minute if this app is still running, rather than starting a second copy.
 */
export function startAfterExit(appImage: string, args: string[], pid: number = process.pid, shell: string | null = findBash()): void {
  const wait = 'i=0; while kill -0 "$1" 2>/dev/null; do i=$((i+1)); [ $i -gt 300 ] && exit 0; sleep 0.2; done; shift; exec "$@"'
  // dash (Ubuntu's /bin/sh) can't close descriptors above 9, bash can
  const closeAll = 'for f in /proc/$$/fd/*; do n=${f##*/}; [ "$n" -gt 2 ] 2>/dev/null && eval "exec $n>&-"; done 2>/dev/null; '
  const script = shell ? closeAll + wait : wait
  spawn(shell ?? '/bin/sh', ['-c', script, 'sshbar-restart', String(pid), appImage, ...args], { detached: true, stdio: 'ignore', cwd: '/' }).unref()
}

function findBash(): string | null {
  return ['/bin/bash', '/usr/bin/bash'].find((p) => existsSync(p)) ?? null
}

/** Menu entries made for the old file (by AppImageLauncher, Gear Lever, or by hand) start the new one instead. */
export async function repointLaunchers(dir: string, from: string, to: string): Promise<string[]> {
  const changed: string[] = []
  let names: string[]
  try {
    names = (await fs.readdir(dir)).filter((n) => n.endsWith('.desktop'))
  } catch {
    return changed
  }
  for (const n of names) {
    const p = join(dir, n)
    try {
      const st = await fs.stat(p)
      if (!st.isFile() || st.size > 64 * 1024) continue
      const text = await fs.readFile(p, 'utf8')
      if (!text.includes(from)) continue
      await fs.writeFile(p, text.split(from).join(to))
      changed.push(p)
    } catch {
      // someone else's file we can't read or write: leave it
    }
  }
  return changed
}
