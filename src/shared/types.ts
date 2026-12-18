// Types shared between the main process, preload bridge and renderer.

/** Where a secret (password / passphrase) comes from at connect time. */
export type CredentialRef =
  | { source: 'prompt' }
  | { source: 'local' }
  | { source: 'protonpass'; shareId: string; itemId: string; title?: string }

/** Where a private key comes from at connect time. */
export type KeyRef =
  | { source: 'file'; path: string }
  | { source: 'local' }
  | { source: 'protonpass'; shareId: string; itemId: string; title?: string }

export type AuthMethod = 'password' | 'key' | 'agent'
export type AgentKind = 'system' | 'protonpass' | 'custom'

export interface HostAuth {
  method: AuthMethod
  password: CredentialRef
  key: KeyRef
  passphrase: CredentialRef
  agent: AgentKind
  agentSocket: string
}

export interface Host {
  id: string
  label: string
  group: string
  hostname: string
  port: number
  username: string
  auth: HostAuth
  /** Connect through this saved host (ProxyJump). '' = direct connection. */
  jumpHostId: string
  forwards: PortForward[]
  /** Let the server use this computer's SSH agent (ForwardAgent). Desktop only. */
  forwardAgent: boolean
  /** starred: listed first, under Favourites */
  favorite: boolean
  tags: string[]
  notes: string
  createdAt: number
  updatedAt: number
}

export type HostInput = Omit<Host, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }

export type ForwardType = 'local' | 'remote' | 'dynamic'

export interface PortForward {
  id: string
  type: ForwardType
  label: string
  /** local/dynamic: address on this computer; remote: address on the server */
  bindAddress: string
  /** 0 = pick a free port */
  bindPort: number
  /** local: reached from the server; remote: reached from this computer; dynamic: unused */
  destHost: string
  destPort: number
  autoStart: boolean
}

export interface ForwardState {
  id: string
  forward: PortForward
  status: 'starting' | 'active' | 'error'
  boundPort?: number
  error?: string
  connections: number
}

export type SecretKind = 'password' | 'key' | 'passphrase'

/** An entry of a right-click menu shown by the operating system. */
export type ContextMenuItem = { id: string; label: string; accelerator?: string; enabled?: boolean } | { type: 'separator' }

/** A saved command that can be pasted or run in a terminal. */
export interface Snippet {
  id: string
  name: string
  command: string
  createdAt: number
  updatedAt: number
}

export type SnippetInput = Pick<Snippet, 'name' | 'command'> & { id?: string }

export interface Settings {
  protonPassCli: string
  protonPassAgentSocket: string
  terminalFontSize: number
  terminalFontFamily: string
  terminalScrollback: number
  terminalCursorStyle: 'block' | 'bar' | 'underline'
  /** right-click in the terminal: show a menu, or copy the selection / paste (PuTTY-style). Desktop only. */
  terminalRightClick: 'menu' | 'copyPaste'
  statsIntervalSec: number
  /** offer matching snippets while typing a command in the terminal */
  snippetSuggestions: boolean
  /** reconnect by itself when an open connection drops (network change, sleep, server restart) */
  autoReconnect: boolean
  /** ask before closing a connected tab, disconnecting it, or quitting with connections open */
  confirmClose: boolean
  /** editor for remote files, e.g. `code` (empty: the system's choice for the file type) */
  editorCommand: string
  /** look for a newer release on GitHub when the app starts */
  checkForUpdates: boolean
  /** release the user chose to skip: no startup notice for it (a later one still shows) */
  skippedUpdate: string
  sync: SyncSettings
  fileSync: FileSyncSettings
}

/** Encrypted sync file in a folder the user syncs themselves (Dropbox, Syncthing, NAS, …). */
export interface FileSyncSettings {
  enabled: boolean
  path: string
  includeSecrets: boolean
  /** desktop: copy the Proton Pass secrets hosts refer to into the file, for phones (no pass-cli there) */
  sharePassSecrets: boolean
  /** human-readable name of the file (Android stores a content:// address in `path`) */
  pathLabel: string
  rememberPassword: boolean
  lastSyncAt: number
  lastError: string
}

/** Login for an SMB share (Android reaches a NAS directly). An empty password means "use the saved one". */
export interface SmbLogin {
  host: string
  port: number
  share: string
  username: string
  password: string
}

export interface SmbEntry {
  name: string
  dir: boolean
  size: number
  modified: number
}

/** The NAS login used last on this device (the password itself never leaves native storage). */
export interface SmbSaved {
  host: string
  port: number
  share: string
  username: string
  dir: string
  hasPassword: boolean
}

export interface FileSyncStatus extends FileSyncSettings {
  /** Enabled, but the master password is not known in this session */
  locked: boolean
  syncing: boolean
}

export interface SyncSettings {
  enabled: boolean
  shareId: string
  vaultName: string
  itemId: string
  lastSyncAt: number
  lastError: string
}

export interface SecretBackendInfo {
  available: boolean
  backend: string
  reason?: string
}

// ---------- Proton Pass ----------

export interface PPStatus {
  installed: boolean
  loggedIn: boolean
  version?: string
  username?: string
  error?: string
}

export interface PPVault {
  shareId: string
  name: string
}

export type PPItemType = 'login' | 'ssh_key' | 'note' | 'custom' | 'alias' | 'credit_card' | 'identity' | 'wifi' | string

export interface PPItem {
  id: string
  shareId: string
  title: string
  type: PPItemType
}

export interface PPAgentStatus {
  running: boolean
  socketPath: string
  detail: string
}

// ---------- Sessions ----------

export type SessionStatus = 'connecting' | 'authenticating' | 'connected' | 'closed' | 'error'

export interface CpuStat {
  percent: number
  cores: number
}

export interface MemStat {
  totalBytes: number
  usedBytes: number
  swapTotalBytes: number
  swapUsedBytes: number
}

export interface NetStat {
  rxBytesPerSec: number
  txBytesPerSec: number
  rxTotalBytes: number
  txTotalBytes: number
  interfaces: string[]
}

export interface DiskStat {
  mount: string
  filesystem: string
  totalBytes: number
  usedBytes: number
}

export interface HostStats {
  at: number
  os?: string
  kernel?: string
  hostname?: string
  cpu?: CpuStat
  mem?: MemStat
  net?: NetStat
  disks: DiskStat[]
  load?: [number, number, number]
  uptimeSec?: number
  supported: boolean
}

export type SessionEvent =
  | { type: 'status'; sessionId: string; status: SessionStatus; message?: string }
  | { type: 'data'; sessionId: string; data: Uint8Array }
  | { type: 'stats'; sessionId: string; stats: HostStats }
  /** `lost`: an established connection dropped (network, sleep, server restart), as opposed to the
   *  user disconnecting, the shell exiting or the connection failing to open. Worth reconnecting. */
  | { type: 'closed'; sessionId: string; reason?: string; lost?: boolean }
  | { type: 'forwards'; sessionId: string; forwards: ForwardState[] }

/**
 * A raw byte stream over a session's SSH connection (the remote desktop viewer runs on one):
 * a command's stdin/stdout, or a TCP connection opened from the server (like `ssh -W`).
 */
export type StreamTarget = { kind: 'exec'; command: string } | { kind: 'tcp'; host: string; port: number }

export interface StreamEnd {
  /** exec: the command's exit status, when it reported one */
  exitCode?: number
  /** exec: the end of what the command wrote to stderr; tcp: why the connection could not be opened */
  error?: string
}

/** Progress of a remote file opened in the local editor. */
export interface EditEvent {
  sessionId: string
  remotePath: string
  name: string
  state: 'opened' | 'saving' | 'saved' | 'error'
  message?: string
}

// ---------- Prompts (main -> renderer -> main) ----------

export interface PromptField {
  label: string
  secret: boolean
}

export type PromptRequest =
  | {
      id: string
      kind: 'hostkey'
      sessionId?: string
      host: string
      port: number
      keyType: string
      fingerprint: string
      /** 'unknown' = first connection, 'changed' = key differs from the stored one */
      state: 'unknown' | 'changed'
      knownFingerprints: string[]
    }
  | {
      id: string
      kind: 'credentials'
      sessionId?: string
      title: string
      message: string
      fields: PromptField[]
      /** Offer a "save on this device" checkbox */
      allowRemember: boolean
      rememberLabel?: string
    }

export interface PromptResponse {
  ok: boolean
  values?: string[]
  /** For hostkey prompts: trust permanently. For credential prompts: save locally. */
  remember?: boolean
}

// ---------- Files ----------

export type FileKind = 'file' | 'dir' | 'link' | 'other'

export interface FileEntry {
  name: string
  path: string
  kind: FileKind
  /** For links: whether the target is a directory */
  isDirLink?: boolean
  size: number
  mtime: number
  mode: number
  permissions: string
}

export interface DirListing {
  path: string
  parent: string | null
  entries: FileEntry[]
}

export interface LocalRoots {
  home: string
  sep: string
  roots: string[]
  downloads: string
}

export type TransferDirection = 'upload' | 'download'
export type TransferState = 'queued' | 'running' | 'done' | 'error' | 'cancelled'

export interface TransferInfo {
  id: string
  sessionId: string
  direction: TransferDirection
  name: string
  source: string
  destination: string
  state: TransferState
  bytesTotal: number
  bytesDone: number
  filesTotal: number
  filesDone: number
  bytesPerSec: number
  error?: string
  startedAt: number
  finishedAt?: number
}

export interface KnownHostEntry {
  hostKey: string
  keyType: string
  fingerprint: string
  addedAt: number
}

export interface SyncResult {
  ok: boolean
  message: string
  pulled: number
  pushed: number
  at: number
}

export interface ImportResult {
  added: number
  skipped: number
}
