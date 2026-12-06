import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checksumFor, installAppImageUpdate, repointLaunchers, runningAppImage, startAfterExit, updatedPath } from '../src/main/appImageUpdate'

describe('AppImage update: names and checksums', () => {
  it('runs only from an x86_64 AppImage on Linux', () => {
    expect(runningAppImage({ APPIMAGE: '/home/u/SSHbar.AppImage' }, 'linux', 'x64')).toBe('/home/u/SSHbar.AppImage')
    expect(runningAppImage({}, 'linux', 'x64')).toBeNull()
    expect(runningAppImage({ APPIMAGE: '/home/u/SSHbar.AppImage' }, 'linux', 'arm64')).toBeNull()
    expect(runningAppImage({ APPIMAGE: '/home/u/SSHbar.AppImage' }, 'win32', 'x64')).toBeNull()
    expect(runningAppImage({ APPIMAGE: 'relative.AppImage' }, 'linux', 'x64')).toBeNull()
  })

  it('swaps the version in the file name, or keeps a name without one', () => {
    expect(updatedPath('/home/u/Apps/SSHbar-1.0.1-x86_64.AppImage', '1.0.1', '1.1.0')).toBe(join('/home/u/Apps', 'SSHbar-1.1.0-x86_64.AppImage'))
    // a browser's second copy keeps its own name
    expect(updatedPath('/d/SSHbar-1.0.1-x86_64(1).AppImage', '1.0.1', '1.1.0')).toBe(join('/d', 'SSHbar-1.1.0-x86_64(1).AppImage'))
    expect(updatedPath('/opt/apps/sshbar.AppImage', '1.0.1', '1.1.0')).toBe('/opt/apps/sshbar.AppImage')
    // whole versions only
    expect(updatedPath('/d/SSHbar-11.0.1-x86_64.AppImage', '1.0.1', '1.1.0')).toBe('/d/SSHbar-11.0.1-x86_64.AppImage')
    expect(updatedPath('/d/SSHbar-1.0.10-x86_64.AppImage', '1.0.1', '1.1.0')).toBe('/d/SSHbar-1.0.10-x86_64.AppImage')
  })

  it('reads sha256sum output', () => {
    const a = 'a'.repeat(64)
    const b = 'B'.repeat(64)
    const sums = `${a}  SSHbar-1.1.0-android.apk\r\n${b} *SSHbar-1.1.0-x86_64.AppImage\n`
    expect(checksumFor(sums, 'SSHbar-1.1.0-x86_64.AppImage')).toBe('b'.repeat(64))
    expect(checksumFor(sums, 'SSHbar-1.1.0-android.apk')).toBe(a)
    expect(checksumFor(sums, 'SSHbar-1.1.0-x86_64.AppImage.zsync')).toBeNull()
    expect(checksumFor('garbage', 'x')).toBeNull()
  })
})

describe('AppImage update: installing', () => {
  let dir: string
  let apps: string
  let old: string
  const newApp = Buffer.from('new AppImage '.repeat(5000))
  const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sshbar-appimage-'))
    apps = join(dir, 'applications')
    mkdirSync(apps)
    old = join(dir, 'SSHbar-1.0.1-x86_64.AppImage')
    writeFileSync(old, 'old AppImage')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** GitHub's release download URLs; `body` overrides what the AppImage download returns */
  const github = (opts: { sums?: string; body?: Buffer; status?: number } = {}) => {
    const asked: string[] = []
    const fetch = async (url: string): Promise<Response> => {
      asked.push(url)
      if (url.endsWith('/SHA256SUMS.txt')) return new Response(opts.sums ?? `${sha(newApp)}  SSHbar-1.1.0-x86_64.AppImage\n`)
      if (url.endsWith('/SSHbar-1.1.0-x86_64.AppImage')) {
        const body = opts.body ?? newApp
        return new Response(new Uint8Array(body), { status: opts.status ?? 200, headers: { 'content-length': String(body.length) } })
      }
      return new Response('Not Found', { status: 404 })
    }
    return { fetch, asked }
  }

  it('replaces the old AppImage with the checked download, and moves menu entries to it', async () => {
    const launcher = join(apps, 'appimagekit_x-SSHbar.desktop')
    writeFileSync(launcher, `[Desktop Entry]\nName=SSHbar\nExec="${old}" %U\nTryExec=${old}\n`)
    writeFileSync(join(apps, 'other.desktop'), '[Desktop Entry]\nExec=/usr/bin/other\n')
    const gh = github()
    const progress: number[] = []

    const target = await installAppImageUpdate({
      current: old,
      currentVersion: '1.0.1',
      version: '1.1.0',
      fetch: gh.fetch,
      launchersDir: apps,
      onProgress: (r, t) => {
        expect(t).toBe(newApp.length)
        progress.push(r)
      }
    })

    expect(gh.asked).toEqual([
      'https://github.com/sshbar/SSHBar/releases/download/v1.1.0/SHA256SUMS.txt',
      'https://github.com/sshbar/SSHBar/releases/download/v1.1.0/SSHbar-1.1.0-x86_64.AppImage'
    ])
    expect(target).toBe(join(dir, 'SSHbar-1.1.0-x86_64.AppImage'))
    expect(readFileSync(target)).toEqual(newApp)
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o755)
    // only one SSHbar left, and no half-finished download
    expect(readdirSync(dir).filter((n) => n !== 'applications')).toEqual(['SSHbar-1.1.0-x86_64.AppImage'])
    expect(progress.at(-1)).toBe(newApp.length)
    expect(readFileSync(launcher, 'utf8')).toBe(`[Desktop Entry]\nName=SSHbar\nExec="${target}" %U\nTryExec=${target}\n`)
    expect(readFileSync(join(apps, 'other.desktop'), 'utf8')).toContain('/usr/bin/other')
  })

  it('keeps a file name without a version, so its shortcuts keep working', async () => {
    const plain = join(dir, 'sshbar.AppImage')
    writeFileSync(plain, 'old')
    const target = await installAppImageUpdate({ current: plain, currentVersion: '1.0.1', version: '1.1.0', fetch: github().fetch, launchersDir: apps })
    expect(target).toBe(plain)
    expect(readFileSync(plain)).toEqual(newApp)
  })

  it("leaves the old AppImage alone when the download doesn't match the checksum", async () => {
    const tampered = Buffer.from(newApp)
    tampered[10] ^= 1
    await expect(
      installAppImageUpdate({ current: old, currentVersion: '1.0.1', version: '1.1.0', fetch: github({ body: tampered }).fetch, launchersDir: apps })
    ).rejects.toThrow(/checksum/)
    expect(readFileSync(old, 'utf8')).toBe('old AppImage')
    expect(readdirSync(dir).sort()).toEqual(['SSHbar-1.0.1-x86_64.AppImage', 'applications'])
  })

  it('stops before downloading when the release has no AppImage, and on HTTP errors', async () => {
    const gh = github({ sums: `${'c'.repeat(64)}  SSHbar-1.1.0-android.apk\n` })
    await expect(installAppImageUpdate({ current: old, currentVersion: '1.0.1', version: '1.1.0', fetch: gh.fetch })).rejects.toThrow(/has no SSHbar-1.1.0-x86_64.AppImage/)
    expect(gh.asked).toHaveLength(1)

    await expect(installAppImageUpdate({ current: old, currentVersion: '1.0.1', version: '1.1.0', fetch: github({ status: 503 }).fetch })).rejects.toThrow(/503/)
    expect(readdirSync(dir).sort()).toEqual(['SSHbar-1.0.1-x86_64.AppImage', 'applications'])

    await expect(installAppImageUpdate({ current: old, currentVersion: '1.0.1', version: '../../evil', fetch: gh.fetch })).rejects.toThrow(/Invalid version/)
  })

  it("explains when it can't write next to the AppImage", async () => {
    const missing = join(dir, 'gone', 'SSHbar-1.0.1-x86_64.AppImage')
    await expect(installAppImageUpdate({ current: missing, currentVersion: '1.0.1', version: '1.1.0', fetch: github().fetch })).rejects.toThrow(/Can't write to .*release page/)
    expect(existsSync(join(dir, 'gone'))).toBe(false)
  })

  // the real restart was checked by hand on an AppImage in WSL; this covers the waiting
  it.skipIf(process.platform === 'win32')('starts the new version only after the old app has exited', async () => {
    const oldApp = spawn('sleep', ['1'])
    const started = join(dir, 'started')
    startAfterExit('/bin/sh', ['-c', `echo "$0 $1" > "${started}"`, 'with', 'args'], oldApp.pid)
    await new Promise((r) => setTimeout(r, 500))
    expect(existsSync(started)).toBe(false)
    await new Promise((r) => oldApp.on('exit', r))
    for (let i = 0; i < 30 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 100))
    expect(readFileSync(started, 'utf8').trim()).toBe('with args')
  })

  it('skips launcher folders it cannot read', async () => {
    expect(await repointLaunchers(join(dir, 'nope'), '/a', '/b')).toEqual([])
  })
})
