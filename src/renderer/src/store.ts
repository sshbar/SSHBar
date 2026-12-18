import { create } from 'zustand'
import type { FileSyncStatus, ForwardState, Host, HostInput, HostStats, PromptRequest, SessionStatus, Settings, Snippet, TransferInfo } from '../../shared/types'
import type { UpdateInfo } from '../../shared/updateCheck'
import { api } from './api'
import { disposeTerminal, pushTerminalData, terminalControls } from './terminalBus'
import { errorText } from './format'

export type SessionView = 'terminal' | 'files' | 'ports' | 'desktop'

export interface SessionState {
  id: string
  hostId: string
  label: string
  subtitle: string
  status: SessionStatus
  message?: string
  stats?: HostStats
  cpuHistory: number[]
  netHistory: { rx: number; tx: number }[]
  view: SessionView
  filesOpened: boolean
  /** the remote desktop viewer was opened: keep it (and its connection) while other views show */
  desktopOpened: boolean
  forwards: ForwardState[]
  /** automatic reconnection after a dropped connection: `at` is when the next try starts (0 = trying now) */
  retry?: { attempt: number; at: number }
}

export interface Toast {
  id: number
  kind: 'info' | 'error' | 'success'
  text: string
}

type Page = 'hosts' | 'snippets' | 'settings'

interface State {
  ready: boolean
  hosts: Host[]
  settings: Settings | null
  sessions: Record<string, SessionState>
  tabs: string[]
  active: Page | string
  prompts: PromptRequest[]
  transfers: Record<string, TransferInfo>
  toasts: Toast[]
  editor: HostInput | null
  fileSync: FileSyncStatus | null
  snippets: Snippet[]
  /** session whose snippet palette is open */
  palette: string | null
  /** newer release found by the startup check, until dismissed */
  updateNotice: UpdateInfo | null
  /** the AppImage can install `updateNotice` itself */
  canInstallUpdate: boolean
  /** progress of "Update now" */
  updateInstall: UpdateInstall | null
  /** a connected tab waiting for "are you sure?" before it closes or disconnects */
  closing: { sessionId: string; action: 'close' | 'disconnect' } | null

  init(): Promise<void>
  openPalette(sessionId: string | null): void
  setActive(id: Page | string): void
  connect(hostId: string): Promise<void>
  /** `auto`: a scheduled retry after a dropped connection (keeps counting attempts) */
  reconnect(sessionId: string, auto?: boolean): Promise<void>
  /** stop retrying a dropped connection */
  stopRetry(sessionId: string): void
  closeTab(sessionId: string): void
  /** close or disconnect, asking first if the tab is connected (Settings → confirmClose) */
  requestClose(sessionId: string, action: 'close' | 'disconnect'): void
  /** answer the question from requestClose; `dontAsk` turns the question off */
  answerClose(confirmed: boolean, dontAsk?: boolean): void
  setView(sessionId: string, view: SessionView): void
  setForwards(sessionId: string, forwards: ForwardState[]): void
  openEditor(host: HostInput | null): void
  updateSettings(patch: Partial<Settings>): Promise<void>
  toast(kind: Toast['kind'], text: string): void
  dismissToast(id: number): void
  resolvePrompt(id: string): void
  /** hide the update notice; `skip` also stops it from coming back for this version */
  dismissUpdate(skip: boolean): void
  /** show the update notice for a newer release */
  offerUpdate(info: UpdateInfo): Promise<void>
  /** download and install the release in `updateNotice` (AppImage only) */
  installUpdate(): Promise<void>
}

export type UpdateInstall = { version: string } & ({ phase: 'downloading'; percent: number | null } | { phase: 'ready' } | { phase: 'failed'; message: string })

const HISTORY = 60

// Automatic reconnection: quick at first, then every 30 s, for about 10 minutes in all.
const RETRY_DELAYS_S = [1, 2, 4, 8, 15, 30]
const MAX_RETRIES = 25
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Failures that retrying can't fix: the user cancelled, or the server refused the login or key. */
function needsTheUser(reason: string | undefined): boolean {
  return /cancel|authenticat|password|passphrase|host key|rejected|not accept|agent found|key file|private key|no longer exists|loop/i.test(reason ?? '')
}

function terminalNotice(sessionId: string, text: string): void {
  pushTerminalData(sessionId, new TextEncoder().encode(`\r\n\x1b[2m[SSHbar] ${text}\x1b[0m\r\n`))
}
let toastSeq = 1
let initOnce: Promise<void> | null = null
/** let startup (and a first connection) finish before talking to GitHub */
const UPDATE_CHECK_DELAY_MS = 5000

export const useStore = create<State>((set, get) => ({
  ready: false,
  hosts: [],
  settings: null,
  sessions: {},
  tabs: [],
  active: 'hosts',
  prompts: [],
  transfers: {},
  toasts: [],
  editor: null,
  fileSync: null,
  snippets: [],
  palette: null,
  closing: null,
  updateNotice: null,
  canInstallUpdate: false,
  updateInstall: null,

  openPalette(sessionId) {
    set({ palette: sessionId })
  },

  init() {
    // React StrictMode runs effects twice in development: subscribe exactly once,
    // otherwise every terminal chunk and every prompt would be delivered twice.
    initOnce ??= (async () => {
      const [hosts, settings, fileSync, snippets] = await Promise.all([api.hosts.list(), api.settings.get(), api.fileSync.status(), api.snippets.list()])
      set({ hosts, settings, fileSync, snippets, ready: true })
      subscribe()
      setTimeout(() => void checkForUpdatesAtStartup(), UPDATE_CHECK_DELAY_MS)
    })()
    return initOnce

    async function checkForUpdatesAtStartup(): Promise<void> {
      if (!get().settings?.checkForUpdates) return
      // offline, firewalled or rate-limited: say nothing, the next start tries again
      const info = await api.updates.check().catch(() => null)
      if (info?.available && info.latest !== get().settings?.skippedUpdate) await get().offerUpdate(info)
    }

    function subscribe(): void {

    api.hosts.onChanged((hosts) => set({ hosts }))
    api.settings.onChanged((settings) => set({ settings }))
    api.fileSync.onStatus((fileSync) => set({ fileSync }))
    api.snippets.onChanged((snippets) => set({ snippets }))

    api.ssh.onEvent((ev) => {
      if (ev.type === 'data') return pushTerminalData(ev.sessionId, ev.data)
      const s = get().sessions[ev.sessionId]
      if (!s) return
      if (ev.type === 'status') {
        const retry = ev.status === 'connected' ? undefined : s.retry
        set({ sessions: { ...get().sessions, [s.id]: { ...s, status: ev.status, message: ev.message, retry } } })
      } else if (ev.type === 'stats') {
        const cpuHistory = ev.stats.cpu ? [...s.cpuHistory, ev.stats.cpu.percent].slice(-HISTORY) : s.cpuHistory
        const netHistory = ev.stats.net
          ? [...s.netHistory, { rx: ev.stats.net.rxBytesPerSec, tx: ev.stats.net.txBytesPerSec }].slice(-HISTORY)
          : s.netHistory
        set({ sessions: { ...get().sessions, [s.id]: { ...s, stats: ev.stats, cpuHistory, netHistory } } })
      } else if (ev.type === 'forwards') {
        set({ sessions: { ...get().sessions, [s.id]: { ...s, forwards: ev.forwards } } })
      } else if (ev.type === 'closed') {
        const status = s.status === 'error' ? 'error' : 'closed'
        const message = ev.reason ?? s.message
        // keep trying after a drop, and after each failed try, unless it needs the user (login, cancel)
        const retrying = get().settings?.autoReconnect && (ev.lost || (s.retry && !needsTheUser(ev.reason)))
        const attempt = (s.retry?.attempt ?? 0) + 1
        if (retrying && attempt <= MAX_RETRIES) {
          const delay = RETRY_DELAYS_S[Math.min(attempt - 1, RETRY_DELAYS_S.length - 1)] * 1000
          if (ev.lost) terminalNotice(s.id, `Connection lost${ev.reason ? `: ${ev.reason}` : ''}`)
          clearTimeout(retryTimers.get(s.id))
          retryTimers.set(s.id, setTimeout(() => void get().reconnect(s.id, true), delay))
          set({ sessions: { ...get().sessions, [s.id]: { ...s, status, message, retry: { attempt, at: Date.now() + delay } } } })
        } else {
          const gaveUp = retrying ? 'Stopped reconnecting after 10 minutes. ' : ''
          set({ sessions: { ...get().sessions, [s.id]: { ...s, status, message: gaveUp + (message ?? ''), retry: undefined } } })
        }
      }
    })

    api.prompts.onRequest((req) => {
      if (!get().prompts.some((p) => p.id === req.id)) set({ prompts: [...get().prompts, req] })
    })
    api.prompts.onCancel((id) => set({ prompts: get().prompts.filter((p) => p.id !== id) }))

    api.sftp.onTransfer((t) => {
      if (!get().sessions[t.sessionId]) return
      set({ transfers: { ...get().transfers, [t.id]: t } })
    })
    api.sftp.onEdit((ev) => {
      if (ev.state === 'opened') get().toast('info', `Opened ${ev.name}. Each time you save it in your editor, it's uploaded to the server.`)
      else if (ev.state === 'saved') get().toast('success', `Saved ${ev.name} to the server`)
      else if (ev.state === 'error') get().toast('error', `${ev.name}: ${ev.message ?? 'not saved'}`)
    })

    // back online: don't wait for the next scheduled try
    globalThis.addEventListener?.('online', () => {
      for (const s of Object.values(get().sessions)) if (s.retry && s.retry.at > 0) void get().reconnect(s.id, true)
    })
    }
  },

  setActive(id) {
    set({ active: id })
  },

  async connect(hostId) {
    const host = get().hosts.find((h) => h.id === hostId)
    if (!host) return
    const id = crypto.randomUUID()
    const s: SessionState = {
      id,
      hostId,
      label: host.label,
      subtitle: `${host.username ? host.username + '@' : ''}${host.hostname}`,
      status: 'connecting',
      cpuHistory: [],
      netHistory: [],
      view: 'terminal',
      filesOpened: false,
      desktopOpened: false,
      forwards: []
    }
    // Insert the session BEFORE api.ssh.open so immediate startup events (e.g. missing jump host, ECONNREFUSED) are never dropped.
    set({ sessions: { ...get().sessions, [id]: s }, tabs: [...get().tabs, id], active: id })
    try {
      await api.ssh.open(hostId, 120, 32, id)
    } catch (e) {
      get().closeTab(id)
      get().toast('error', errorText(e))
    }
  },

  async reconnect(sessionId, auto = false) {
    clearTimeout(retryTimers.get(sessionId))
    retryTimers.delete(sessionId)
    const old = get().sessions[sessionId]
    if (!old) return
    const host = get().hosts.find((h) => h.id === old.hostId)
    if (!host) {
      get().stopRetry(sessionId)
      return get().toast('error', 'This host no longer exists')
    }
    // Same session id: the tab, the terminal's scrollback and the file panes carry on.
    terminalNotice(sessionId, auto && old.retry ? `Reconnecting (attempt ${old.retry.attempt})…` : 'Reconnecting…')
    set({
      sessions: {
        ...get().sessions,
        [sessionId]: {
          ...old,
          label: host.label,
          subtitle: `${host.username ? host.username + '@' : ''}${host.hostname}`,
          status: 'connecting',
          message: 'Reconnecting…',
          stats: undefined,
          cpuHistory: [],
          netHistory: [],
          forwards: [],
          retry: auto && old.retry ? { attempt: old.retry.attempt, at: 0 } : undefined
        }
      }
    })
    const size = terminalControls(sessionId)?.size() ?? { cols: 120, rows: 32 }
    try {
      await api.ssh.open(old.hostId, size.cols, size.rows, sessionId)
    } catch (e) {
      const cur = get().sessions[sessionId]
      if (cur) set({ sessions: { ...get().sessions, [sessionId]: { ...cur, status: 'error', message: errorText(e), retry: undefined } } })
    }
  },

  stopRetry(sessionId) {
    clearTimeout(retryTimers.get(sessionId))
    retryTimers.delete(sessionId)
    const s = get().sessions[sessionId]
    if (s?.retry) set({ sessions: { ...get().sessions, [sessionId]: { ...s, retry: undefined } } })
  },

  closeTab(sessionId) {
    clearTimeout(retryTimers.get(sessionId))
    retryTimers.delete(sessionId)
    void api.ssh.close(sessionId)
    void api.sftp.clearTransfers(sessionId)
    disposeTerminal(sessionId)
    const tabs = get().tabs
    const idx = tabs.indexOf(sessionId)
    const nextTabs = tabs.filter((t) => t !== sessionId)
    const sessions = { ...get().sessions }
    delete sessions[sessionId]
    const transfers = Object.fromEntries(Object.entries(get().transfers).filter(([, t]) => t.sessionId !== sessionId))
    let active = get().active
    if (active === sessionId) active = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? 'hosts'
    const palette = get().palette === sessionId ? null : get().palette
    set({ tabs: nextTabs, sessions, active, transfers, palette })
  },

  requestClose(sessionId, action) {
    const s = get().sessions[sessionId]
    if (s?.status === 'connected' && get().settings?.confirmClose !== false) {
      set({ closing: { sessionId, action } })
      return
    }
    set({ closing: { sessionId, action } })
    get().answerClose(true)
  },

  answerClose(confirmed, dontAsk) {
    const c = get().closing
    set({ closing: null })
    if (!c || !confirmed) return
    if (dontAsk) void get().updateSettings({ confirmClose: false })
    if (c.action === 'close') get().closeTab(c.sessionId)
    else {
      get().stopRetry(c.sessionId)
      void api.ssh.close(c.sessionId)
    }
  },

  setView(sessionId, view) {
    const s = get().sessions[sessionId]
    if (!s) return
    set({ sessions: { ...get().sessions, [sessionId]: { ...s, view, filesOpened: s.filesOpened || view === 'files', desktopOpened: s.desktopOpened || view === 'desktop' } } })
  },

  setForwards(sessionId, forwards) {
    const s = get().sessions[sessionId]
    if (s) set({ sessions: { ...get().sessions, [sessionId]: { ...s, forwards } } })
  },

  openEditor(host) {
    set({ editor: host })
  },

  async updateSettings(patch) {
    try {
      const settings = await api.settings.update(patch)
      set({ settings })
    } catch (e) {
      get().toast('error', errorText(e))
    }
  },

  toast(kind, text) {
    const id = toastSeq++
    set({ toasts: [...get().toasts, { id, kind, text }] })
    setTimeout(() => get().dismissToast(id), kind === 'error' ? 7000 : 3500)
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) })
  },

  resolvePrompt(id) {
    set({ prompts: get().prompts.filter((p) => p.id !== id) })
  },

  dismissUpdate(skip) {
    const notice = get().updateNotice
    set({ updateNotice: null })
    if (skip && notice) void get().updateSettings({ skippedUpdate: notice.latest })
  },

  async offerUpdate(info) {
    const canInstallUpdate = await api.updates.canInstall().catch(() => false)
    // a download already running (or done) for this version keeps its progress
    const cur = get().updateInstall
    const keep = cur?.version === info.latest && cur.phase !== 'failed'
    set({ updateNotice: info, canInstallUpdate, updateInstall: keep ? cur : null })
  },

  async installUpdate() {
    const notice = get().updateNotice
    const phase = get().updateInstall?.phase
    if (!notice || phase === 'downloading' || phase === 'ready') return
    const version = notice.latest
    set({ updateInstall: { version, phase: 'downloading', percent: null } })
    const off = api.updates.onProgress(({ received, total }) => {
      if (get().updateInstall?.phase === 'downloading') set({ updateInstall: { version, phase: 'downloading', percent: total ? Math.floor((received * 100) / total) : null } })
    })
    try {
      await api.updates.install(version)
      set({ updateInstall: { version, phase: 'ready' } })
    } catch (e) {
      set({ updateInstall: { version, phase: 'failed', message: errorText(e) } })
    } finally {
      off()
    }
  }
}))
