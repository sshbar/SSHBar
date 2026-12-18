import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve, sep } from 'node:path'
import type { DirListing, FileEntry, LocalRoots } from '../shared/types'
import { permString } from './ssh/sftp'

export async function localRoots(downloads: string): Promise<LocalRoots> {
  const roots: string[] = []
  if (process.platform === 'win32') {
    const letters = [...'CDEFGHIJKLMNOPQRSTUVWXYZ']
    const checks = await Promise.all(
      letters.map(async (letter) => {
        const drive = `${letter}:\\`
        try {
          await fs.access(drive)
          return drive
        } catch {
          return null
        }
      })
    )
    for (const d of checks) if (d) roots.push(d)
  } else {
    roots.push('/')
  }
  return { home: homedir(), sep, roots, downloads }
}

export async function localList(path: string): Promise<DirListing> {
  const dir = resolve(path)
  const names = await fs.readdir(dir)
  const entries: FileEntry[] = []
  await Promise.all(
    names.map(async (name) => {
      const full = join(dir, name)
      try {
        const lst = await fs.lstat(full)
        const entry: FileEntry = {
          name,
          path: full,
          kind: lst.isDirectory() ? 'dir' : lst.isFile() ? 'file' : lst.isSymbolicLink() ? 'link' : 'other',
          size: lst.size,
          mtime: lst.mtimeMs,
          mode: lst.mode,
          permissions: permString(lst.mode)
        }
        if (lst.isSymbolicLink()) {
          try {
            const st = await fs.stat(full)
            entry.isDirLink = st.isDirectory()
            entry.size = st.size
          } catch {
            entry.isDirLink = false
          }
        }
        entries.push(entry)
      } catch {
        /* unreadable entry: skip */
      }
    })
  )
  const root = parse(dir).root
  return { path: dir, parent: dir === root ? null : dirname(dir), entries }
}

export async function localMkdir(path: string): Promise<void> {
  await fs.mkdir(path)
}

export async function localRename(from: string, to: string): Promise<void> {
  try {
    const dst = await fs.lstat(to)
    // Allow case-only renames on case-insensitive filesystems (same underlying file).
    const src = await fs.lstat(from)
    const sameFile = src.dev === dst.dev && src.ino === dst.ino && from.toLowerCase() === to.toLowerCase()
    if (!sameFile) throw new Error(`Already exists: ${to}`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  await fs.rename(from, to)
}

/** File types the OS runs (rather than opens in a viewer) when you open them. */
const RUNNABLE_EXT: Record<string, string[]> = {
  win32: [
    '.exe', '.com', '.bat', '.cmd', '.msi', '.msix', '.appx', '.ps1', '.vbs', '.vbe', '.js', '.jse',
    '.wsf', '.wsh', '.hta', '.scr', '.pif', '.cpl', '.lnk', '.reg', '.jar', '.application', '.url',
    '.msc', '.msp', '.inf', '.scf', '.chm', '.appref-ms', '.settingcontent-ms', '.library-ms',
    '.searchconnector-ms', '.website', '.msh', '.msh1', '.msh2', '.mshxml', '.msh1xml', '.msh2xml'
  ],
  darwin: [
    '.app', '.command', '.tool', '.sh', '.bash', '.zsh', '.pkg', '.mpkg', '.jar', '.terminal',
    '.workflow', '.scpt', '.scptd', '.applescript', '.action', '.inetloc', '.fileloc', '.dmg'
  ],
  linux: ['.sh', '.run', '.bin', '.appimage', '.desktop', '.jar', '.deb', '.rpm', '.py', '.pl']
}

/** Would opening this file run a program? (By type, or an executable bit on macOS/Linux.) */
export async function isRunnable(path: string, platform: string = process.platform): Promise<boolean> {
  const list = RUNNABLE_EXT[platform] ?? RUNNABLE_EXT.linux
  const checkExt = (p: string): boolean => {
    const cleaned = platform === 'win32' ? p.replace(/[. ]+$/, '') : p
    return list.includes(parse(cleaned).ext.toLowerCase())
  }
  if (checkExt(path)) return true
  if (platform === 'win32') return false
  try {
    const real = await fs.realpath(path).catch(() => path)
    if (real !== path && checkExt(real)) return true
    const st = await fs.stat(path)
    return st.isFile() && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}
