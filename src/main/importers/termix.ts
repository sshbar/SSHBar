// Converts a Termix host export ("Export hosts" / share JSON) into SSHbar hosts.
// Self-contained (type-only imports) so scripts can run it directly with Node's type stripping.
import { randomUUID } from 'node:crypto'
import type { HostAuth, HostInput } from '../../shared/types'

interface TermixCredential {
  alias?: string
  name?: string
  authType?: string
  username?: string
}

interface TermixHost {
  name?: string
  ip?: string
  port?: number | string
  username?: string
  folder?: string | null
  authType?: string
  credentialAlias?: string | null
  connectionType?: string
  tags?: unknown
  notes?: string
}

export interface TermixExport {
  exportedAt?: string
  credentials?: TermixCredential[]
  hosts: TermixHost[]
}

export function isTermixExport(x: unknown): x is TermixExport {
  const o = x as Partial<TermixExport>
  return (
    !!o &&
    typeof o === 'object' &&
    Array.isArray(o.hosts) &&
    o.hosts.length > 0 &&
    o.hosts.every((h) => h && typeof h === 'object' && 'ip' in h && ('authType' in h || 'connectionType' in h))
  )
}

export interface TermixConvertOptions {
  /** Auth for hosts whose key lived in Termix (authType "key" or a key credential). */
  keyAuth?: HostAuth
}

export interface TermixConvertResult {
  hosts: HostInput[]
  skipped: { name: string; reason: string }[]
}

const promptAuth = (): HostAuth => ({
  method: 'password',
  password: { source: 'prompt' },
  key: { source: 'file', path: '' },
  passphrase: { source: 'prompt' },
  agent: 'system',
  agentSocket: ''
})

/**
 * Termix exports never contain passwords or private keys, so:
 *  - password hosts become "ask every time" (tick "save on this device" on first connect)
 *  - key / credential hosts use `keyAuth` when given; otherwise they fall back to a password
 *    prompt with a note naming the Termix credential so the key can be chosen later
 */
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export function convertTermix(data: TermixExport, opts: TermixConvertOptions = {}): TermixConvertResult {
  const rawCreds = Array.isArray(data.credentials) ? data.credentials : []
  const creds = new Map(
    rawCreds
      .filter((c): c is TermixCredential => Boolean(c) && typeof c === 'object' && typeof c.alias === 'string' && c.alias.length > 0)
      .map((c) => [c.alias!, c])
  )
  const hosts: HostInput[] = []
  const skipped: TermixConvertResult['skipped'] = []

  for (const t of Array.isArray(data.hosts) ? data.hosts : []) {
    if (!t || typeof t !== 'object') continue
    const name = str(t.name).trim() || str(t.ip).trim()
    const type = (str(t.connectionType) || 'ssh').toLowerCase()
    if (type !== 'ssh') {
      skipped.push({ name, reason: `${type.toUpperCase()} connections are not supported` })
      continue
    }
    const hostname = str(t.ip).trim()
    if (!hostname || /[\s/\\]/.test(hostname)) {
      skipped.push({ name, reason: 'missing or invalid address' })
      continue
    }
    const port = Number(t.port)
    const credAlias = str(t.credentialAlias)
    const cred = credAlias ? creds.get(credAlias) : undefined
    const authType = str(t.authType).toLowerCase()
    const credAuthType = (str(cred?.authType) || 'key').toLowerCase()
    const usesKey = authType === 'key' || (authType === 'credential' && credAuthType !== 'password')

    const notes: string[] = []
    let auth: HostAuth
    if (usesKey && opts.keyAuth) {
      auth = structuredClone(opts.keyAuth)
    } else {
      auth = promptAuth()
      if (usesKey) notes.push(`Termix used ${cred ? `the key credential "${credAlias}"` : 'an SSH key'} for this host — choose a key in the host editor.`)
    }
    if (t.notes && typeof t.notes === 'string') notes.unshift(t.notes)

    hosts.push({
      id: randomUUID(),
      label: name,
      group: str(t.folder).trim(),
      hostname,
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
      username: (str(t.username) || str(cred?.username)).trim(),
      auth,
      jumpHostId: '',
      forwards: [],
      forwardAgent: false,
      favorite: false,
      tags: Array.isArray(t.tags) ? t.tags.filter((x): x is string => typeof x === 'string') : [],
      notes: notes.join('\n')
    })
  }
  return { hosts, skipped }
}
