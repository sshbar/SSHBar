// Host validation shared by the desktop (Electron main) and mobile apps. No Node-only imports.
import type { CredentialRef, Host, HostInput, KeyRef, PortForward } from './types'
import { normalizeAuth } from './defaults'

const randomUUID = (): string => globalThis.crypto.randomUUID()

function str(v: unknown, max = 1024): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

function sanitizeCred(c: unknown): CredentialRef {
  const r = (c ?? {}) as Record<string, unknown>
  if (r.source === 'local') return { source: 'local' }
  if (r.source === 'protonpass' && typeof r.shareId === 'string' && typeof r.itemId === 'string') {
    return { source: 'protonpass', shareId: str(r.shareId, 256), itemId: str(r.itemId, 256), title: str(r.title, 256) }
  }
  return { source: 'prompt' }
}

function sanitizeKey(k: unknown): KeyRef {
  const r = (k ?? {}) as Record<string, unknown>
  if (r.source === 'local') return { source: 'local' }
  if (r.source === 'protonpass' && typeof r.shareId === 'string' && typeof r.itemId === 'string') {
    return { source: 'protonpass', shareId: str(r.shareId, 256), itemId: str(r.itemId, 256), title: str(r.title, 256) }
  }
  return { source: 'file', path: str(r.path, 4096) }
}

function port(v: unknown, allowZero: boolean): number {
  const n = Number(v)
  return Number.isInteger(n) && n >= (allowZero ? 0 : 1) && n < 65536 ? n : -1
}

export function sanitizeForwards(list: unknown): PortForward[] {
  if (!Array.isArray(list)) return []
  const out: PortForward[] = []
  for (const raw of list.slice(0, 50)) {
    const f = (raw ?? {}) as Record<string, unknown>
    const type = f.type === 'remote' || f.type === 'dynamic' ? f.type : f.type === 'local' ? 'local' : null
    if (!type) continue
    const bindPort = port(f.bindPort, true)
    const destPort = type === 'dynamic' ? 0 : port(f.destPort, false)
    const destHost = type === 'dynamic' ? '' : str(f.destHost, 255).trim()
    if (bindPort < 0 || destPort < 0 || (type !== 'dynamic' && !destHost)) continue
    out.push({
      id: typeof f.id === 'string' && f.id ? f.id.slice(0, 64) : randomUUID(),
      type,
      label: str(f.label, 100),
      bindAddress: str(f.bindAddress, 255).trim() || '127.0.0.1',
      bindPort,
      destHost,
      destPort,
      autoStart: f.autoStart !== false
    })
  }
  return out
}

/**
 * Host ids key the secret stores ("<id>:<kind>"), which also hold the sync file's master password
 * ("__sync_file__:password") and Proton Pass copies ("pp:…"). A synced or imported host must not be
 * able to name one of those, so ids are plain: letters, digits, ".", "_" and "-", starting with a
 * letter or digit (app-made ids are UUIDs). Anything else maps to a stable plain id, the same on every load.
 */
export function safeHostId(v: string): string {
  const id = v.slice(0, 64)
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : ('x' + id.replace(/[^A-Za-z0-9._-]/g, '_')).slice(0, 64)
}

/** Validate and normalise untrusted host data (from the renderer, an import file or a sync payload). */
export function sanitizeHost(input: Partial<HostInput> & Partial<Host>, now = Date.now()): Host {
  const port = Number(input.port)
  const auth = normalizeAuth(input.auth)
  const hostname = str(input.hostname, 255).trim()
  if (!hostname) throw new Error('Hostname is required')
  if (/[\s/\\]/.test(hostname)) throw new Error('Hostname must not contain spaces or slashes')
  const id = typeof input.id === 'string' && input.id ? safeHostId(input.id) : randomUUID()
  const jump = str(input.jumpHostId, 64)
  const jumpHostId = jump ? safeHostId(jump) : ''
  return {
    id,
    label: str(input.label, 200).trim() || hostname,
    group: str(input.group, 200).trim(),
    hostname,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
    username: str(input.username, 255).trim(),
    auth: {
      method: auth.method,
      password: sanitizeCred(auth.password),
      key: sanitizeKey(auth.key),
      passphrase: sanitizeCred(auth.passphrase),
      agent: auth.agent,
      agentSocket: str(auth.agentSocket, 4096)
    },
    jumpHostId: jumpHostId === id ? '' : jumpHostId,
    forwards: sanitizeForwards(input.forwards),
    forwardAgent: input.forwardAgent === true,
    favorite: input.favorite === true,
    tags: Array.isArray(input.tags) ? input.tags.filter((t) => typeof t === 'string').map((t) => t.slice(0, 64)).slice(0, 32) : [],
    notes: str(input.notes, 10_000),
    createdAt: typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? input.createdAt : now,
    updatedAt: typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : now
  }
}
