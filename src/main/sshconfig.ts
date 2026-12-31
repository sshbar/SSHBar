import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Host, HostInput, PortForward } from '../shared/types'
import { emptyHost } from '../shared/defaults'
import { sanitizeHost } from '../shared/hostModel'

interface Block {
  patterns: string[]
  options: [string, string][]
}

function globRe(p: string): RegExp {
  return new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
}

function matches(patterns: string[], alias: string): boolean {
  let ok = false
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globRe(p.slice(1)).test(alias)) return false
    } else if (globRe(p).test(alias)) ok = true
  }
  return ok
}

/** A # starts a comment only at the beginning of an unquoted argument. Keep
 * backslashes in paths unless they escape whitespace, a quote or a backslash. */
function configArgs(value: string): string[] {
  const args: string[] = []
  let quote = ''
  let word = ''
  let started = false
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (!started && c === '#') break
    if (!quote && /\s/.test(c)) {
      if (started) args.push(word)
      started = false
      word = ''
      continue
    }
    started = true
    if (c === '\\' && /[\s'"\\]/.test(value[i + 1] ?? '')) word += value[++i]
    else if (c === quote) quote = ''
    else if (!quote && (c === '"' || c === "'")) quote = c
    else word += c
  }
  if (started) args.push(word)
  return args
}

/** Parse OpenSSH client config text into blocks (Include is resolved; Match blocks are skipped). */
export function parseSshConfig(text: string, baseDir = join(homedir(), '.ssh'), depth = 0, seen = new Set<string>()): Block[] {
  const blocks: Block[] = [{ patterns: ['*'], options: [] }]
  let cur: Block | null = blocks[0]
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    const args = configArgs(m[2])
    if (key === 'host') {
      cur = { patterns: args.filter(Boolean), options: [] }
      blocks.push(cur)
    } else if (key === 'match') {
      // Report the skipped block in the preview without keeping Match exec commands.
      blocks.push({ patterns: [], options: [['Match', '']] })
      cur = null
    } else if (key === 'include' && cur !== null && depth < 5) {
      for (const inc of args) {
        if (!inc) continue
        const path = isAbsolute(inc)
          ? inc
          : inc === '~' || inc.startsWith('~/') || inc.startsWith('~\\')
            ? join(homedir(), inc.slice(1))
            : join(baseDir, inc)
        const base = basename(path)
        const files = /[*?]/.test(base)
          ? (() => {
              try {
                const re = globRe(base)
                return readdirSync(dirname(path))
                  .filter((f) => re.test(f))
                  .sort()
                  .map((f) => join(dirname(path), f))
              } catch {
                return []
              }
            })()
          : [path]
        for (const f of files) {
          let real = f
          try {
            real = realpathSync(f)
          } catch {
            continue
          }
          if (seen.has(real)) continue
          seen.add(real)
          try {
            const sub = parseSshConfig(readFileSync(real, 'utf8'), baseDir, depth + 1, seen)
            if (sub[0]?.options.length) cur.options.push(...sub[0].options)
            blocks.push(...sub.slice(1))
          } catch {
            /* missing include */
          }
        }
      }
    } else if (cur && args.length) {
      cur.options.push([m[1], args.join(' ')])
    }
  }
  return blocks
}

/** Turn parsed config into host records for every concrete (non-wildcard) Host alias. */
export type ImportedHost = HostInput & { jumpAlias?: string }

/** Split "[bind_address:]port" (also "[::1]:port", "*:port" and ":port"). */
function splitBind(v: string): { address: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(v)
  if (m) {
    const rawAddr = m[1] ?? m[2] ?? ''
    return { address: rawAddr === '' || rawAddr === '*' ? '0.0.0.0' : rawAddr, port: Number(m[3]) }
  }
  return { address: '127.0.0.1', port: Number(v) }
}

/** Parse LocalForward / RemoteForward / DynamicForward values into port forwards. */
export function parseForward(kind: 'localforward' | 'remoteforward' | 'dynamicforward', value: string): PortForward | null {
  const [bindSpec, destSpec] = value.trim().split(/\s+/)
  if (!bindSpec) return null
  const bind = splitBind(bindSpec)
  if (!Number.isInteger(bind.port) || bind.port < 0 || bind.port > 65535) return null
  const base = { id: randomUUID(), label: '', bindAddress: bind.address, bindPort: bind.port, autoStart: true }
  if (kind === 'dynamicforward') return { ...base, type: 'dynamic', destHost: '', destPort: 0 }
  if (!destSpec) return null
  const dest = splitBind(destSpec)
  if (!Number.isInteger(dest.port) || dest.port < 1 || dest.port > 65535 || (dest.address === '127.0.0.1' && !destSpec.includes(':'))) return null
  return { ...base, type: kind === 'localforward' ? 'local' : 'remote', destHost: dest.address, destPort: dest.port }
}

/** `ProxyJump [user@]alias[:port]` → alias, when it is a single hop (chains can't be mapped to one host). */
export function proxyJumpAlias(value: string | undefined): string | undefined {
  if (!value || value.includes(',') || value.toLowerCase() === 'none') return undefined
  return value.replace(/^[^@]*@/, '').replace(/:\d+$/, '')
}

interface ImportEnvironment {
  hasAgent: boolean
  defaultKey?: string
}

export function hostsFromSshConfig(blocks: Block[], env: ImportEnvironment): ImportedHost[] {
  const aliases: string[] = []
  for (const b of blocks) {
    for (const p of b.patterns) {
      if (!/[*?!]/.test(p) && !aliases.includes(p)) aliases.push(p)
    }
  }
  const out: ImportedHost[] = []
  for (const alias of aliases) {
    const opts = new Map<string, string>()
    const forwards: PortForward[] = []
    for (const b of blocks) {
      if (!matches(b.patterns, alias)) continue
      for (const [name, v] of b.options) {
        const k = name.toLowerCase()
        // forwards accumulate (every matching line applies); everything else is first-match-wins
        if (k === 'localforward' || k === 'remoteforward' || k === 'dynamicforward') {
          const f = parseForward(k, v)
          if (f) forwards.push(f)
        } else if (!opts.has(k)) opts.set(k, v)
      }
    }
    const h = emptyHost()
    h.forwards = forwards
    h.label = alias
    h.hostname = opts.get('hostname')?.replace(/%h/g, alias) ?? alias
    h.port = Number(opts.get('port')) || 22
    h.username = opts.get('user') ?? ''
    h.group = 'Imported'
    h.forwardAgent = opts.get('forwardagent')?.toLowerCase() === 'yes'
    // Mirror what `ssh` would do: explicit IdentityFile, else the agent, else a default key, else password.
    const identity = opts.get('identityfile')
    const agentSock = opts.get('identityagent')
    if (identity && identity.toLowerCase() !== 'none') {
      h.auth.method = 'key'
      h.auth.key = { source: 'file', path: identity }
    } else if (agentSock && agentSock.toLowerCase() !== 'none') {
      h.auth.method = 'agent'
      h.auth.agent = agentSock === 'SSH_AUTH_SOCK' ? 'system' : 'custom'
      h.auth.agentSocket = agentSock === 'SSH_AUTH_SOCK' ? '' : agentSock
    } else if (!agentSock && env.hasAgent) {
      h.auth.method = 'agent'
      h.auth.agent = 'system'
    } else if (!identity && env.defaultKey) {
      h.auth.method = 'key'
      h.auth.key = { source: 'file', path: env.defaultKey }
    }
    const notes: string[] = []
    const jumpAlias = proxyJumpAlias(opts.get('proxyjump'))
    if (opts.get('proxyjump')?.includes(',')) notes.push(`ProxyJump ${opts.get('proxyjump')} (multi-hop chains must be set up host by host)`)
    if (opts.has('proxycommand')) notes.push('ProxyCommand is unsupported. Configure a jump host if needed.')
    h.notes = notes.join('\n')
    out.push({ ...h, jumpAlias })
  }
  return out
}

const supported = new Set(['hostname', 'port', 'user', 'forwardagent', 'identityfile', 'identityagent', 'proxyjump', 'localforward', 'remoteforward', 'dynamicforward'])

/** Resolve aliases and jump references once, so confirmation saves exactly the hosts shown. */
export function planSshConfigImport(blocks: Block[], existing: Host[], env: ImportEnvironment) {
  const additions: Host[] = []
  const duplicates: string[] = []
  const invalid: string[] = []
  const unsupported = new Map<string, string>()
  for (const block of blocks) {
    for (const [name, value] of block.options) {
      const key = name.toLowerCase()
      if (!supported.has(key) || (key === 'proxyjump' && value.includes(','))) unsupported.set(key, name)
    }
  }
  // Block zero is the implicit global default. Only show patterns actually written in the file.
  const patterns = new Set(blocks.slice(1).flatMap((b) => b.patterns.filter((p) => /[*?!]/.test(p))))
  const idByAlias = new Map(existing.map((h) => [h.label.toLowerCase(), h.id]))
  const endpoint = (h: Host): string => JSON.stringify([h.hostname.toLowerCase(), h.port, h.username])
  const ids = new Map(existing.map((h) => [endpoint(h), h.id]))
  const jumps = new Map<Host, string>()
  for (const input of hostsFromSshConfig(blocks, env)) {
    let h: Host
    try {
      h = sanitizeHost(input)
    } catch {
      invalid.push(input.label)
      continue
    }
    const key = endpoint(h)
    const duplicate = ids.get(key)
    idByAlias.set(input.label.toLowerCase(), duplicate ?? h.id)
    if (duplicate) {
      duplicates.push(input.label)
      continue
    }
    ids.set(key, h.id)
    additions.push(h)
    if (input.jumpAlias) jumps.set(h, input.jumpAlias)
  }
  for (const [host, alias] of jumps) {
    const id = idByAlias.get(alias.toLowerCase())
    if (id && id !== host.id) host.jumpHostId = id
    else {
      unsupported.set('proxyjump', 'ProxyJump')
      host.notes = [host.notes, `ProxyJump ${alias} (no matching jump host)`].filter(Boolean).join('\n')
    }
  }

  // Limit the native dialog to short lists of names. Never include option values.
  const lines: string[] = []
  const summarize = (title: string, names: string[]): void => {
    if (!names.length) return
    const shown = names.slice(0, 5).map((n) => n.replace(/[\x00-\x1f]/g, ' ').slice(0, 48))
    const more = names.length - shown.length
    lines.push(`${title} (${names.length}) — ${shown.join(', ')}${more ? ` and ${more} more` : ''}`)
  }
  summarize('New hosts', additions.map((h) => h.label))
  summarize('Skipped duplicates', duplicates)
  summarize('Skipped invalid hosts', invalid)
  summarize('Patterns used only as rules', [...patterns])
  summarize('Unsupported settings', [...unsupported.values()])
  return { additions, skipped: duplicates.length + invalid.length, detail: lines.join('\n\n') }
}
