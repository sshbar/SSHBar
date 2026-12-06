import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isRunnable } from '../src/main/localfs'

describe('opening local files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sshbar-localfs-'))
  const file = (name: string, mode = 0o644): string => {
    const p = join(dir, name)
    writeFileSync(p, 'x')
    chmodSync(p, mode)
    return p
  }

  it('treats Windows programs and scripts as runnable, by type', async () => {
    for (const name of ['setup.exe', 'deploy.BAT', 'run.ps1', 'x.msi', 'link.lnk']) {
      expect(await isRunnable(file(name), 'win32'), name).toBe(true)
    }
    for (const name of ['notes.txt', 'photo.png', 'backup.tar.gz', 'report.pdf']) {
      expect(await isRunnable(file(name), 'win32'), name).toBe(false)
    }
  })

  it('treats scripts and files with an executable bit as runnable on Linux and macOS', async () => {
    expect(await isRunnable(file('install.sh'), 'linux')).toBe(true)
    expect(await isRunnable(file('Tool.command'), 'darwin')).toBe(true)
    expect(await isRunnable(file('readme.md'), 'linux')).toBe(false)
    if (process.platform !== 'win32') {
      expect(await isRunnable(file('server-binary', 0o755), 'linux')).toBe(true)
    }
  })
})
