import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, powerMonitor, safeStorage, session as electronSession, shell, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  Host,
  HostInput,
  ImportResult,
  PromptResponse,
  SecretBackendInfo,
  SecretKind,
  SessionEvent,
  Settings,
  TransferInfo
} from '../shared/types'
import { HostStore, sanitizeForwards, sanitizeHost } from './store/hosts'
import { SecretStore, type Cipher } from './store/secrets'
import { SettingsStore } from './store/settings'
import { KnownHostsStore } from './store/knownHosts'
import { ProtonPass, defaultAgentSocket } from './protonpass'
import { SshSession, expandHome, type PromptInput } from './ssh/session'
import { remoteList, remoteMkdir, remoteRealpath, remoteRemove, remoteRename } from './ssh/sftp'
import { TransferManager } from './transfers'
import { isRunnable, localList, localMkdir, localRename, localRoots } from './localfs'
import { parseSshConfig, planSshConfigImport } from './sshconfig'
import { syncHosts } from './sync'
import { SyncScheduler } from './syncScheduler'
import { FileSync } from './fileSync'
import { passRef, type PassSecret } from '../shared/vaultSync'
import { SnippetStore } from './store/snippets'
import { checkForUpdate } from '../shared/updateCheck'
import { isOwnPage } from './appUrl'
import { sanitizeStreamTarget } from '../shared/desktop'
import type { ClientChannel } from 'ssh2'
import { installAppImageUpdate, runningAppImage, startAfterExit } from './appImageUpdate'
import { convertTermix, isTermixExport } from './importers/termix'
import { RemoteEdits, editorLauncher } from './remoteEdit'

// ---------------------------------------------------------------------------
// Bootstrapping
// ---------------------------------------------------------------------------

if (process.env.SSHBAR_DATA_DIR) app.setPath('userData', process.env.SSHBAR_DATA_DIR)
// Opened from Finder or the Dock, a Mac app gets only /usr/bin:/bin:/usr/sbin:/sbin, so editors like
// `code` or `subl` (Settings → Editing remote files) wouldn't be found. Add the usual install places.
if (process.platform === 'darwin') {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean)
  for (const d of ['/opt/homebrew/bin', '/usr/local/bin']) if (!dirs.includes(d)) dirs.push(d)
  process.env.PATH = dirs.join(':')
}

const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()

let win: BrowserWindow | null = null

let cipherInfo: Promise<SecretBackendInfo> | undefined
const cipher: Cipher = {
  info() {
    if (!app.isReady()) return Promise.resolve({ available: false, backend: 'none', reason: 'app not ready' })
    cipherInfo ??= (async (): Promise<SecretBackendInfo> => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        return { available: false, backend: 'none', reason: 'OS keychain is not available' }
      }
      if (process.platform === 'linux') {
        const b = safeStorage.getSelectedStorageBackend()
        if (b === 'basic_text' || b === 'unknown') {
          return { available: false, backend: b, reason: 'no system keyring found (install GNOME Keyring or KWallet)' }
        }
        return { available: true, backend: b }
      }
      return { available: true, backend: process.platform === 'darwin' ? 'macOS Keychain' : 'Windows DPAPI' }
    })().catch((e) => {
      cipherInfo = undefined
      throw e
    })
    return cipherInfo
  },
  encrypt: (s) => safeStorage.encryptStringAsync(s),
  decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result
}

function toTilde(p: string): string {
  const home = homedir()
  if (p === home) return '~'
  return p.startsWith(home + sep) ? '~' + p.slice(home.length) : p
}

function isAllowedExternalUrl(raw: string, allowMailto: boolean): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol === 'http:' || u.protocol === 'https:') return true
    if (allowMailto && u.protocol === 'mailto:') return true
    return false
  } catch {
    return false
  }
}

const dataDir = app.getPath('userData')

/**
 * One-time move of hosts/settings from the folder used before the rename (SSHBuddy). Saved
 * secrets are not copied: they were encrypted under the old app name's keychain entry, so the
 * affected hosts simply ask for their password again.
 */
function migrateFromSSHBuddy(): void {
  if (process.env.SSHBAR_DATA_DIR) return
  const legacy = join(app.getPath('appData'), 'SSHBuddy')
  if (legacy === dataDir || existsSync(join(dataDir, 'hosts.json')) || !existsSync(join(legacy, 'hosts.json'))) return
  mkdirSync(dataDir, { recursive: true })
  for (const f of ['hosts.json', 'settings.json', 'known_hosts.json', 'snippets.json']) {
    try {
      if (existsSync(join(legacy, f))) copyFileSync(join(legacy, f), join(dataDir, f))
    } catch {
      /* best effort */
    }
  }
}
migrateFromSSHBuddy()
const hosts = new HostStore(dataDir)
const secrets = new SecretStore(dataDir, cipher)
const settings = new SettingsStore(dataDir)
const snippets = new SnippetStore(dataDir)
const knownHosts = new KnownHostsStore(dataDir, [join(homedir(), '.ssh', 'known_hosts'), join(homedir(), '.ssh', 'known_hosts2')])
const protonPass = new ProtonPass(() => settings.get().protonPassCli)
const sessions = new Map<string, SshSession>()

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

// ---------------------------------------------------------------------------
// Prompts: the main process asks, the renderer shows a dialog and answers.
// ---------------------------------------------------------------------------

const pendingPrompts = new Map<string, { resolve: (r: PromptResponse) => void; sessionId?: string }>()

function askRenderer(req: PromptInput): Promise<PromptResponse> {
  if (!win || win.isDestroyed()) return Promise.resolve({ ok: false })
  const id = randomUUID()
  return new Promise((resolve) => {
    pendingPrompts.set(id, { resolve, sessionId: req.sessionId })
    send('prompt:request', { ...req, id })
  })
}

function cancelPrompts(sessionId: string): void {
  for (const [id, p] of pendingPrompts) {
    if (p.sessionId === sessionId) {
      pendingPrompts.delete(id)
      p.resolve({ ok: false })
      send('prompt:cancel', id)
    }
  }
}

// ---------------------------------------------------------------------------
// Sessions & transfers
// ---------------------------------------------------------------------------

const transfers = new TransferManager(
  (id) => sessions.get(id),
  (t: TransferInfo) => send('transfer:update', t)
)

// Remote files open in a local editor. Copies live in the app's own data folder (private to this user).
const editDir = join(dataDir, 'editing')
const editTargets = new Map<string, string>()
const closingTabs = new Map<string, Promise<void>>()
const remoteEdits = new RemoteEdits({
  tempRoot: editDir,
  sftp: (id) => {
    const s = session(id)
    if (s.status !== 'connected' || s.editTarget !== editTargets.get(id)) throw new Error('The original server is disconnected')
    return s.sftp()
  },
  openInEditor: (path) =>
    editorLauncher({
      command: settings.get().editorCommand,
      platform: process.platform,
      runnable: isRunnable,
      openPath: (p) => shell.openPath(p)
    })(path),
  confirmOverwrite: async (name) => {
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'File changed on the server',
      message: `${name} changed on the server after you opened it.`,
      detail: 'Saving now replaces those changes with your version.',
      buttons: ['Replace with my version', "Don't save"],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    }
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    return response === 0
  },
  emit: (ev) => send('edit:event', ev)
})

/** A stalled SFTP request must not trap the user in a tab or prevent quitting.
 * Unconfirmed copies stay in the editing folder for recovery on the next launch. */
async function finishEdits(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, 10_000) })])
  } catch (e) {
    console.warn('Could not finish remote edits', e)
  } finally {
    clearTimeout(timer)
  }
}

async function offerEditRecovery(): Promise<void> {
  const files = await remoteEdits.recoverOnStartup()
  if (!files.length || !win || win.isDestroyed()) return
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Recover remote edits',
    message: files.length === 1 ? 'One local copy may contain unsent edits.' : `${files.length} local copies may contain unsent edits.`,
    detail: `Review the copies in ${editDir} before deleting them. You can upload any changes you want to keep from the Files tab.`,
    buttons: ['Show in folder', 'Later'],
    cancelId: 1
  })
  if (response === 0) shell.showItemInFolder(files.length === 1 ? files[0] : editDir)
}

function emitSession(s: SshSession, ev: SessionEvent): void {
  const id = ev.sessionId
  if (sessions.get(id) !== s) return
  send('ssh:event', ev.type === 'closed' && closingTabs.has(id) ? { ...ev, lost: false } : ev)
  if (ev.type === 'status' && ev.status === 'connected' && editTargets.has(id)) {
    if (editTargets.get(id) === s.editTarget) remoteEdits.resumeSession(id)
    else {
      editTargets.delete(id)
      void finishEdits(remoteEdits.closeSession(id))
    }
  }
  if (ev.type !== 'closed') return
  sessions.delete(id)
  transfers.cancelSession(id)
  cancelPrompts(id)
  for (const [sid, st] of streams) {
    if (st.sessionId !== id) continue
    streams.delete(sid)
    try {
      st.ch.close()
    } catch {
      /* ignore */
    }
  }
  // A failed retry has lost=false too. Keep watching until logout, tab close or a change of target.
  if (ev.reason === 'Shell exited' && editTargets.delete(id)) void finishEdits(remoteEdits.closeSession(id))
}

async function agentSocketFor(host: Host): Promise<string | undefined> {
  const a = host.auth
  if (a.agent === 'custom') return a.agentSocket ? expandHome(a.agentSocket) : undefined
  if (a.agent === 'protonpass') {
    const sock = settings.get().protonPassAgentSocket || defaultAgentSocket()
    if (process.platform !== 'win32' && !existsSync(sock)) {
      await protonPass.agentStart(sock)
    }
    return sock
  }
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent'
  return undefined
}

async function rememberSecret(host: Host, kind: SecretKind, value: string): Promise<void> {
  await secrets.set(host.id, kind, value)
  const current = hosts.get(host.id)
  if (!current) return
  if (kind === 'password') current.auth.password = { source: 'local' }
  if (kind === 'passphrase') current.auth.passphrase = { source: 'local' }
  await hosts.save(current)
}

/** Raw byte streams over a session (the remote desktop viewer); they end with the session's connection. */
const streams = new Map<string, { sessionId: string; ch: ClientChannel }>()
const openingStreams = new Set<string>()

function session(id: string): SshSession {
  const s = sessions.get(id)
  if (!s) throw new Error('This session is no longer connected')
  return s
}

// ---------------------------------------------------------------------------
// Proton Pass host sync (debounced after local edits)
// ---------------------------------------------------------------------------

const passSync = new SyncScheduler(
  () => settings.get().sync,
  async () => {
    const res = await syncHosts(protonPass, hosts, settings, snippets)
    send('settings:changed', settings.get())
    return res
  }
)

/** Fetch the Proton Pass secrets the hosts refer to (each item once), for the sync file's phone copies. */
async function collectPassSecrets(list: Host[]): Promise<Record<string, PassSecret>> {
  const out: Record<string, PassSecret> = {}
  const wanted = new Map<string, { shareId: string; itemId: string; key: boolean; password: boolean }>()
  for (const h of list) {
    const a = h.auth
    const add = (ref: { shareId: string; itemId: string }, kind: 'key' | 'password'): void => {
      const id = passRef(ref.shareId, ref.itemId)
      const w = wanted.get(id) ?? { shareId: ref.shareId, itemId: ref.itemId, key: false, password: false }
      w[kind] = true
      wanted.set(id, w)
    }
    if (a.method === 'password' && a.password.source === 'protonpass') add(a.password, 'password')
    if (a.method === 'key' && a.key.source === 'protonpass') add(a.key, 'key')
    if (a.method === 'key' && a.passphrase.source === 'protonpass') add(a.passphrase, 'password')
  }
  for (const [id, w] of wanted) {
    try {
      const entry: PassSecret = {}
      if (w.key) {
        const k = await protonPass.sshKey(w.shareId, w.itemId)
        entry.privateKey = k.privateKey
        if (k.passphrase) entry.passphrase = k.passphrase
      }
      if (w.password) entry.password = await protonPass.password(w.shareId, w.itemId)
      out[id] = entry
    } catch {
      /* unreachable item (or CLI logged out): keep whatever copy the file already has */
    }
  }
  return out
}

const fileSync = new FileSync({
  hosts,
  secrets,
  settings,
  snippets,
  passSecrets: () => ({ collect: collectPassSecrets }),
  onStatus: (s) => send('fileSync:status', s)
})
secrets.onChange((fromSync) => {
  if (!fromSync) fileSync.scheduleSync()
})

hosts.onChange((list, source) => {
  send('hosts:changed', list)
  if (source !== 'file') fileSync.scheduleSync()
  if (source !== 'protonpass') passSync.schedule()
})

snippets.onChange((list, source) => {
  send('snippets:changed', list)
  if (source !== 'file') fileSync.scheduleSync()
  if (source !== 'protonpass') passSync.schedule()
})

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

const RENDERER_FILE = join(__dirname, '../renderer/index.html')

const isAppUrl = (url: string): boolean => isOwnPage(url, process.env.ELECTRON_RENDERER_URL, pathToFileURL(RENDERER_FILE).href)

function isTrustedSender(e: IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return isAppUrl(e.senderFrame?.url ?? '')
}

function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>): void {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!isTrustedSender(e)) throw new Error('Untrusted sender')
    return fn(...(args as A))
  })
}

function str(v: unknown): string {
  if (typeof v !== 'string') throw new Error('Invalid argument')
  return v
}

function strArray(v: unknown, max = 10_000): string[] {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string')) throw new Error('Invalid argument')
  return v
}

function secretKind(v: unknown): SecretKind {
  if (v !== 'password' && v !== 'key' && v !== 'passphrase') throw new Error('Invalid secret kind')
  return v
}

function userSecretOwner(v: unknown): string {
  const id = str(v)
  if (!id || id.includes(':') || id === '__sync_file__' || id.startsWith('__')) throw new Error('Invalid host id')
  return id
}

/** The system's own right-click menu; resolves with the chosen item's id, or null when dismissed. */
function showContextMenu(items: unknown): Promise<string | null> {
  return new Promise((resolve) => {
    if (!win || !Array.isArray(items)) return resolve(null)
    const template = items.slice(0, 30).map((raw): Electron.MenuItemConstructorOptions => {
      const it = (raw ?? {}) as Record<string, unknown>
      if (it.type === 'separator') return { type: 'separator' }
      const id = str(it.id)
      return {
        label: str(it.label).slice(0, 100),
        enabled: it.enabled !== false,
        // shown as a hint only: the terminal handles these keys itself
        ...(typeof it.accelerator === 'string' ? { accelerator: it.accelerator, registerAccelerator: false } : {}),
        click: () => resolve(id)
      }
    })
    // On macOS the menu reports closing before the click arrives: give the click a moment to win.
    Menu.buildFromTemplate(template).popup({ window: win, callback: () => setTimeout(() => resolve(null), 150) })
  })
}

function registerIpc(): void {
  // ----- hosts -----
  handle('hosts:list', () => hosts.list())
  handle('hosts:save', (h: HostInput) => hosts.save(h))
  handle('hosts:remove', async (id: string) => {
    const hostId = str(id)
    await hosts.remove(hostId)
    await secrets.removeHost(hostId)
  })
  handle('hosts:duplicate', async (id: string) => {
    const h = hosts.get(str(id))
    if (!h) throw new Error('Host not found')
    const { id: _old, createdAt: _c, updatedAt: _u, ...rest } = h
    // a copy is a starting point for a new host: not a favourite until starred
    const copy = await hosts.save({ ...rest, label: `${h.label} (copy)`, favorite: false })
    await secrets.copyHost(h.id, copy.id)
    return copy
  })
  handle('hosts:importSshConfig', async (): Promise<ImportResult> => {
    const file = join(homedir(), '.ssh', 'config')
    let text: string
    try {
      text = await fs.readFile(file, 'utf8')
    } catch {
      throw new Error(`No SSH config found at ${file}`)
    }
    const defaultKey = ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((k) => join(homedir(), '.ssh', k)).find((p) => existsSync(p))
    if (!win) return { added: 0, skipped: 0 }
    const revision = hosts.revision
    const existing = hosts.list()
    const { additions, skipped, detail } = planSshConfigImport(parseSshConfig(text), existing, {
      hasAgent: !!process.env.SSH_AUTH_SOCK,
      defaultKey: defaultKey ? toTilde(defaultKey) : undefined
    })
    const added = additions.length
    const { response } = await dialog.showMessageBox(win, {
      type: added ? 'question' : 'info',
      title: 'Import SSH config',
      message: added ? `Import ${added} new host${added === 1 ? '' : 's'} from ~/.ssh/config?` : 'No new hosts in ~/.ssh/config',
      detail,
      buttons: added ? ['Import', 'Cancel'] : ['Close'],
      cancelId: added ? 1 : 0,
      defaultId: 0,
      noLink: true
    })
    if (!added || response !== 0) return { added: 0, skipped: 0 }
    await hosts.replaceAll([...existing, ...additions], hosts.tombstones(), () => {
      if (hosts.revision !== revision) throw new Error('Your host list changed during preview. Open the SSH config import again.')
    }, 'local')
    return { added, skipped }
  })
  handle('hosts:exportJson', async () => {
    if (!win) return false
    const res = await dialog.showSaveDialog(win, {
      title: 'Export hosts',
      defaultPath: join(app.getPath('documents'), 'sshbar-hosts.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return false
    await fs.writeFile(res.filePath, JSON.stringify({ app: 'SSHbar', version: 1, hosts: hosts.list() }, null, 2), { mode: 0o600 })
    return true
  })
  handle('hosts:importJson', async (): Promise<ImportResult> => {
    if (!win) return { added: 0, skipped: 0 }
    const res = await dialog.showOpenDialog(win, {
      title: 'Import hosts (SSHbar or Termix export)',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return { added: 0, skipped: 0 }
    const raw = JSON.parse(await fs.readFile(res.filePaths[0], 'utf8')) as { hosts?: unknown[] }
    // Termix exports are recognised and converted (they contain no passwords or keys)
    const incoming = isTermixExport(raw) ? convertTermix(raw).hosts : (raw.hosts ?? [])
    const existing = hosts.list()
    const existingIds = new Set(existing.map((h) => h.id))
    let added = 0
    let skipped = 0
    for (const h of incoming) {
      try {
        const clean = sanitizeHost(h as Host)
        const dup = existing.some((e) => e.hostname === clean.hostname && e.port === clean.port && e.username === clean.username)
        if (existingIds.has(clean.id) || dup) {
          skipped++
          continue
        }
        const saved = await hosts.save(clean)
        existing.push(saved)
        existingIds.add(saved.id)
        added++
      } catch {
        skipped++
      }
    }
    return { added, skipped }
  })

  // ----- snippets -----
  handle('snippets:list', () => snippets.list())
  handle('snippets:save', (s: { id?: string; name: string; command: string }) => snippets.save(s))
  handle('snippets:remove', (id: string) => snippets.remove(str(id)))

  // ----- secrets (write-only from the renderer's point of view) -----
  handle('secrets:backend', () => secrets.backend())
  handle('secrets:set', (hostId: string, kind: SecretKind, value: string) => secrets.set(userSecretOwner(hostId), secretKind(kind), str(value)))
  handle('secrets:has', (hostId: string) => secrets.has(userSecretOwner(hostId)))
  handle('secrets:remove', (hostId: string, kind: SecretKind) => secrets.remove(userSecretOwner(hostId), secretKind(kind)))

  // ----- settings -----
  handle('settings:get', () => settings.get())
  handle('settings:update', async (patch: Partial<Settings>) => {
    const before = settings.get().sync
    const next = await settings.update(patch)
    if (before.enabled !== next.sync.enabled || before.shareId !== next.sync.shareId) passSync.schedule(0)
    return next
  })

  // ----- known hosts -----
  handle('knownHosts:list', () => knownHosts.list())
  handle('knownHosts:remove', (hostKey: string) => knownHosts.remove(str(hostKey)))

  // ----- Proton Pass -----
  handle('pp:status', () => protonPass.status())
  handle('pp:vaults', () => protonPass.vaults())
  handle('pp:items', (shareId: string, type?: 'login' | 'ssh-key') => protonPass.items(str(shareId), type))
  const agentSock = (): string => settings.get().protonPassAgentSocket || defaultAgentSocket()
  handle('pp:agentStatus', () => protonPass.agentStatus(agentSock()))
  handle('pp:agentStart', (shareId?: string) => protonPass.agentStart(agentSock(), shareId || undefined))
  handle('pp:agentStop', () => protonPass.agentStop(agentSock()))
  handle('pp:sync', () => passSync.run())

  // ----- encrypted sync file -----
  handle('fileSync:status', () => fileSync.status())
  handle('fileSync:choosePath', async (mode: 'create' | 'open') => {
    if (!win) return null
    if (mode === 'create') {
      const res = await dialog.showSaveDialog(win, {
        title: 'Create sync file — pick a folder your devices sync (Dropbox, Syncthing, NAS…)',
        defaultPath: join(app.getPath('documents'), 'sshbar-sync.json'),
        filters: [{ name: 'SSHbar sync file', extensions: ['json'] }]
      })
      return res.canceled ? null : (res.filePath ?? null)
    }
    const res = await dialog.showOpenDialog(win, {
      title: 'Open an existing SSHbar sync file',
      filters: [{ name: 'SSHbar sync file', extensions: ['json'] }],
      properties: ['openFile']
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  handle('fileSync:enable', (opts: { path: string; password: string; includeSecrets: boolean; rememberPassword: boolean; create: boolean }) =>
    fileSync.enable({
      path: str(opts?.path),
      password: str(opts?.password),
      includeSecrets: Boolean(opts.includeSecrets),
      rememberPassword: Boolean(opts.rememberPassword),
      create: Boolean(opts.create)
    })
  )
  handle('fileSync:unlock', (password: string, remember: boolean) => fileSync.unlock(str(password), Boolean(remember)))
  handle('fileSync:disable', () => fileSync.disable())
  handle('fileSync:syncNow', () => fileSync.sync())
  handle('fileSync:changePassword', (pw: string) => fileSync.changePassword(str(pw)))
  handle('fileSync:setIncludeSecrets', (v: boolean) => fileSync.setIncludeSecrets(Boolean(v)))
  handle('fileSync:setSharePassSecrets', (v: boolean) => fileSync.setSharePassSecrets(Boolean(v)))

  // ----- SSH -----
  handle('ssh:open', async (hostId: string, cols: number, rows: number, reuseSessionId?: string) => {
    // Reconnecting keeps the session id, so the renderer's tab, terminal and file panes carry on.
    const reuse = typeof reuseSessionId === 'string' && /^[0-9a-f-]{36}$/i.test(reuseSessionId) ? reuseSessionId : undefined
    if (reuse && closingTabs.has(reuse)) await closingTabs.get(reuse)
    if (quitting) throw new Error('SSHbar is closing')
    const host = hosts.get(str(hostId))
    if (!host) throw new Error('Host not found')
    if (reuse) sessions.get(reuse)?.close('Reconnecting')
    const id = reuse ?? randomUUID()
    const s = new SshSession(id, host, {
      settings: () => settings.get(),
      secrets,
      protonPass,
      knownHosts,
      prompt: askRenderer,
      remember: rememberSecret,
      agentSocket: agentSocketFor,
      getHost: (hid) => hosts.get(hid),
      saveUsername: async (h, username) => {
        const current = hosts.get(h.id)
        if (current && !current.username) await hosts.save({ ...current, username })
      },
      emit: (ev) => emitSession(s, ev)
    })
    sessions.set(id, s)
    void s.start(Math.max(10, Number(cols) || 80), Math.max(5, Number(rows) || 24))
    return id
  })
  ipcMain.on('ssh:write', (e, id: string, data: string) => {
    if (isTrustedSender(e) && typeof data === 'string') sessions.get(id)?.write(data)
  })
  ipcMain.on('ssh:resize', (e, id: string, cols: number, rows: number) => {
    if (isTrustedSender(e)) sessions.get(id)?.resize(Number(cols), Number(rows))
  })
  handle('ssh:close', (id: string) => {
    const current = sessions.get(str(id))
    if (closingTabs.has(id)) return closingTabs.get(id)
    if (!editTargets.has(id)) return current?.close('Disconnected')
    const closing = finishEdits(remoteEdits.closeSession(id, current?.status === 'connected')).then(() => {
      closingTabs.delete(id)
      editTargets.delete(id)
      current?.close('Disconnected')
    })
    closingTabs.set(id, closing)
    return closing
  })

  // ----- port forwarding -----
  handle('fwd:list', (id: string) => sessions.get(str(id))?.listForwards() ?? [])
  handle('fwd:start', (id: string, f: unknown) => {
    const [clean] = sanitizeForwards([f])
    if (!clean) throw new Error('Invalid port forward')
    return session(str(id)).startForward(clean)
  })
  handle('fwd:stop', (id: string, fid: string) => sessions.get(str(id))?.stopForward(str(fid)))

  // ----- raw streams (remote desktop) -----
  handle('stream:open', async (sid: string, streamId: string, target: unknown) => {
    const id = str(streamId)
    const sessionId = str(sid)
    if (!/^[0-9a-f-]{36}$/i.test(id) || streams.has(id) || openingStreams.has(id)) throw new Error('Invalid stream id')
    const cleanTarget = sanitizeStreamTarget(target)
    openingStreams.add(id)
    let ch: ClientChannel
    try {
      ch = await session(sessionId).openStream(cleanTarget)
    } finally {
      openingStreams.delete(id)
    }
    if (!sessions.has(sessionId)) {
      ch.close()
      throw new Error('This session is no longer connected')
    }
    const entry = { sessionId, ch }
    streams.set(id, entry)
    let stderr = ''
    let exitCode: number | undefined
    ch.on('data', (b: Buffer) => send('stream:data', id, b))
    ch.stderr?.on('data', (b: Buffer) => (stderr = (stderr + b.toString('utf8')).slice(-2000)))
    ch.on('exit', (code: number | null) => (exitCode = code ?? undefined))
    ch.on('close', () => {
      if (streams.get(id) === entry) streams.delete(id)
      send('stream:end', id, { exitCode, error: stderr || undefined })
    })
  })
  ipcMain.on('stream:write', (e, id: string, data: unknown) => {
    if (isTrustedSender(e) && data instanceof Uint8Array) streams.get(id)?.ch.write(Buffer.from(data))
  })
  ipcMain.on('stream:close', (e, id: string) => {
    if (!isTrustedSender(e)) return
    const s = streams.get(id)
    if (!s) return
    s.ch.end()
    s.ch.close()
  })

  // ----- prompts -----
  ipcMain.on('prompt:respond', (e, id: string, res: PromptResponse) => {
    if (!isTrustedSender(e)) return
    const p = pendingPrompts.get(id)
    if (!p) return
    pendingPrompts.delete(id)
    p.resolve({
      ok: Boolean(res?.ok),
      values: Array.isArray(res?.values) ? res.values.map(String) : undefined,
      remember: Boolean(res?.remember)
    })
  })

  // ----- SFTP -----
  handle('sftp:home', async (id: string) => remoteRealpath(await session(str(id)).sftp(), '.'))
  handle('sftp:list', async (id: string, path: string) => remoteList(await session(str(id)).sftp(), str(path)))
  handle('sftp:mkdir', async (id: string, path: string) => remoteMkdir(await session(str(id)).sftp(), str(path)))
  handle('sftp:rename', async (id: string, from: string, to: string) => remoteRename(await session(str(id)).sftp(), str(from), str(to)))
  handle('sftp:remove', async (id: string, paths: string[]) => {
    const sftp = await session(str(id)).sftp()
    for (const p of strArray(paths)) await remoteRemove(sftp, p)
  })
  const transferOptions = (value: unknown) => {
    if (value === undefined) return undefined
    if (value && typeof value === 'object') {
      if ('saveAs' in value) return { saveAs: strArray(value.saveAs) }
      if ('replaceNames' in value) return { replaceNames: strArray(value.replaceNames) }
    }
    throw new Error('Invalid transfer options')
  }
  handle('sftp:download', (id: string, remotePaths: string[], localDir: string, options?: unknown) => {
    session(str(id))
    return transfers.enqueue(id, 'download', strArray(remotePaths), str(localDir), transferOptions(options))
  })
  handle('sftp:upload', (id: string, localPaths: string[], remoteDir: string, options?: unknown) => {
    session(str(id))
    return transfers.enqueue(id, 'upload', strArray(localPaths), str(remoteDir), transferOptions(options))
  })
  handle('sftp:cancelTransfer', (tid: string) => transfers.cancel(str(tid)))
  handle('sftp:clearTransfers', (id: string) => transfers.clear(str(id)))
  handle('sftp:edit', (id: string, path: string) => {
    const s = session(str(id))
    if (s.status !== 'connected' || closingTabs.has(id) || quitting) throw new Error('This session is no longer connected')
    editTargets.set(id, s.editTarget)
    return remoteEdits.open(id, str(path))
  })

  // ----- local files -----
  handle('local:roots', () => localRoots(app.getPath('downloads')))
  handle('local:list', (path: string) => localList(str(path)))
  handle('local:mkdir', (path: string) => localMkdir(str(path)))
  handle('local:rename', (from: string, to: string) => localRename(str(from), str(to)))
  handle('local:trash', async (paths: string[]) => {
    for (const p of strArray(paths)) await shell.trashItem(p)
  })
  handle('local:open', async (path: string) => {
    const file = str(path)
    // Opening a program runs it. A file just downloaded from a server shouldn't start on a double-click.
    if (await isRunnable(file)) {
      const opts: Electron.MessageBoxOptions = {
        type: 'warning',
        title: 'Run this file?',
        message: `${basename(file)} is a program or script. Opening it runs it on this computer.`,
        detail: 'Only run files you trust, especially ones downloaded from a server.',
        buttons: ['Show in folder', 'Run', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      }
      const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      if (response === 0) return shell.showItemInFolder(file)
      if (response !== 1) return
    }
    const err = await shell.openPath(file)
    if (err) throw new Error(err)
  })
  handle('local:join', (dir: string, name: string) => join(str(dir), str(name)))

  // ----- misc -----
  handle('dialog:pickKeyFile', async () => {
    if (!win) return null
    const sshDir = join(homedir(), '.ssh')
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose a private key',
      defaultPath: existsSync(sshDir) ? sshDir : homedir(),
      properties: ['openFile', 'showHiddenFiles']
    })
    if (res.canceled || !res.filePaths[0]) return null
    return toTilde(res.filePaths[0])
  })
  handle('clipboard:read', () => clipboard.readText())
  handle('clipboard:write', (text: string) => clipboard.writeText(str(text)))
  handle('ui:contextMenu', (items: unknown) => showContextMenu(items))
  handle('app:info', () => ({ version: app.getVersion(), electron: process.versions.electron, platform: process.platform }))
  // net.fetch goes through Chromium's network stack, so system proxy settings apply
  handle('updates:check', () => checkForUpdate(app.getVersion(), (url, init) => net.fetch(url, init), { dev: !app.isPackaged }))
  handle('updates:canInstall', () => app.isPackaged && runningAppImage() !== null)
  handle('updates:install', (version: string) => installUpdate(str(version)))
  handle('updates:restart', () => restartIntoUpdate())
  handle('shell:openExternal', async (url: string) => {
    const u = str(url)
    if (isAllowedExternalUrl(u, true)) await shell.openExternal(u)
  })
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function buildMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 920,
    minHeight: 560,
    show: false,
    title: 'SSHbar',
    backgroundColor: '#0f1218',
    autoHideMenuBar: true,
    icon: join(__dirname, '../../build/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  win.once('ready-to-show', () => win?.show())
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url, false)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    // only the dev server reloads itself; the packaged app never navigates
    if (!(process.env.ELECTRON_RENDERER_URL && isAppUrl(url))) e.preventDefault()
  })
  // macOS: closing the window keeps the app running, as Mac apps do. Hide it instead of destroying it,
  // so the SSH sessions and port forwards that keep running stay visible when the app is reopened.
  win.on('close', (e) => {
    if (process.platform === 'darwin' && !quitting) {
      e.preventDefault()
      win?.hide()
      return
    }
    // Windows/Linux: closing the window quits, which ends every connection: ask first
    if (process.platform !== 'darwin' && needsQuitConfirmation()) {
      e.preventDefault()
      void confirmQuit().then((ok) => ok && win?.close())
    }
  })
  // Windows: logging off or shutting down must not wait for "Quit SSHbar?"
  win.on('session-end', () => {
    quitConfirmed = true
  })
  win.on('closed', () => {
    win = null
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(RENDERER_FILE)
}

let quitting = false
let finishingEdits = false
/** the user already agreed to end the open connections (or there were none to ask about) */
let quitConfirmed = false
let askingToQuit = false

function needsQuitConfirmation(): boolean {
  if (quitConfirmed || !settings.get().confirmClose) return false
  return [...sessions.values()].some((s) => s.status === 'connected')
}

/** "Quit SSHbar?" when connections are open; remembers a yes, and "Don't ask again". */
async function confirmQuit(verb: 'Quit' | 'Restart' = 'Quit'): Promise<boolean> {
  if (askingToQuit) return false
  askingToQuit = true
  try {
    const open = [...sessions.values()].filter((s) => s.status === 'connected').length
    win?.show()
    const opts: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: [verb, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: open === 1 ? `${verb} SSHbar? A connection is still open.` : `${verb} SSHbar? ${open} connections are still open.`,
      detail: `${verb === 'Quit' ? 'Quitting' : 'Restarting'} ends them, and anything still running in their terminals stops.`,
      checkboxLabel: "Don't ask again"
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response !== 0) return false
    if (r.checkboxChecked) await settings.update({ confirmClose: false })
    quitConfirmed = true
    return true
  } finally {
    askingToQuit = false
  }
}

// ---------------------------------------------------------------------------
// Linux AppImage: install a new version over this one (see appImageUpdate.ts)

let updateInstall: Promise<string> | null = null
/** the new AppImage, once installed: "Restart now" starts it */
let installedAppImage: string | null = null

function installUpdate(version: string): Promise<void> {
  const current = runningAppImage()
  if (!app.isPackaged || !current) return Promise.reject(new Error('Only the AppImage can update itself'))
  updateInstall ??= (async () => {
    let last = 0
    try {
      return (installedAppImage = await installAppImageUpdate({
        current,
        currentVersion: app.getVersion(),
        version,
        fetch: (url, init) => net.fetch(url, init),
        launchersDir: join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'applications'),
        onProgress: (received, total) => {
          // a few updates a second are plenty for a progress bar
          const now = Date.now()
          if (now - last < 250 && received !== total) return
          last = now
          send('updates:progress', { received, total })
        }
      }))
    } finally {
      updateInstall = null
    }
  })()
  return updateInstall.then(() => undefined)
}

async function restartIntoUpdate(): Promise<void> {
  if (!installedAppImage) return
  if (needsQuitConfirmation() && !(await confirmQuit('Restart'))) return
  quitConfirmed = true
  startAfterExit(installedAppImage, process.argv.slice(1))
  app.quit()
}

app.on('second-instance', () => {
  if (win) {
    win.show()
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

app.whenReady().then(() => {
  if (!isPrimaryInstance) return
  // the page needs no browser permissions (camera, location, notifications, clipboard reads…):
  // the clipboard and everything else go through the main process
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false))
  electronSession.defaultSession.setPermissionCheckHandler(() => false)
  registerIpc()
  buildMenu()
  // macOS / Linux: the same when the computer shuts down or restarts
  powerMonitor.on('shutdown', () => {
    quitConfirmed = true
  })
  createWindow()
  passSync.schedule(1500)
  void fileSync.init()
  void offerEditRecovery().catch((e) => console.warn('Could not check for unsent edits', e))
  app.on('activate', () => {
    if (win) win.show()
    else createWindow()
  })
})

app.on('before-quit', (e) => {
  if (finishingEdits) {
    e.preventDefault()
    return
  }
  // Cmd+Q on macOS, File → Exit on Windows/Linux
  if (needsQuitConfirmation()) {
    e.preventDefault()
    void confirmQuit().then((ok) => ok && app.quit())
    return
  }
  if (!quitting && (remoteEdits.hasOpenEdits() || closingTabs.size)) {
    e.preventDefault()
    quitting = true
    finishingEdits = true
    void finishEdits(Promise.all([...closingTabs.values(), remoteEdits.disposeAll(true)])).then(() => {
      finishingEdits = false
      app.quit()
    })
    return
  }
  quitting = true
  passSync.cancel()
  fileSync.dispose()
  for (const s of sessions.values()) s.close('Application closed')
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
