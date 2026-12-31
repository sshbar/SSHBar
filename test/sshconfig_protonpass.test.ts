import { describe, expect, it } from 'vitest'
import { hostsFromSshConfig, parseSshConfig, planSshConfigImport } from '../src/main/sshconfig'
import { extractPassword, extractSshKey } from '../src/main/protonpass'
import { sanitizeHost } from '../src/shared/hostModel'

describe('~/.ssh/config import', () => {
  const cfg = `
Host *
  User defaultuser
  ServerAliveInterval 30

Host web prod-web
  HostName 10.0.0.5
  Port 2200
  IdentityFile ~/.ssh/web_ed25519

Host db
  HostName db.internal
  User postgres
  ProxyJump bastion

Host bastion
  HostName bastion.example.com

Host *.corp
  User corpuser

Match host foo
  User ignored
`
  it('creates one host per concrete alias with first-match-wins semantics', () => {
    const hosts = hostsFromSshConfig(parseSshConfig(cfg, '/nonexistent'), { hasAgent: false, defaultKey: '~/.ssh/id_ed25519' })
    const by = Object.fromEntries(hosts.map((h) => [h.label, h]))
    expect(Object.keys(by)).toEqual(['web', 'prod-web', 'db', 'bastion'])
    expect(by.web).toMatchObject({ hostname: '10.0.0.5', port: 2200, username: 'defaultuser' })
    expect(by.web.auth).toMatchObject({ method: 'key', key: { source: 'file', path: '~/.ssh/web_ed25519' } })
    // Host * comes first, so its User wins (OpenSSH semantics)
    expect(by.db.username).toBe('defaultuser')
    expect(by.db.jumpAlias).toBe('bastion')
    expect(by.db.notes).toBe('')
    expect(by.bastion.auth).toMatchObject({ method: 'key', key: { path: '~/.ssh/id_ed25519' } })
  })

  it('maps single-hop ProxyJump values to an alias', async () => {
    const { proxyJumpAlias } = await import('../src/main/sshconfig')
    expect(proxyJumpAlias('bastion')).toBe('bastion')
    expect(proxyJumpAlias('ops@bastion:2200')).toBe('bastion')
    expect(proxyJumpAlias('a,b')).toBeUndefined()
    expect(proxyJumpAlias('none')).toBeUndefined()
  })

  it('previews duplicate aliases and resolves jumps through both saved and new hosts', () => {
    const saved = sanitizeHost({ id: 'known', hostname: 'gw.example', label: 'old name' })
    const text = `Host app
      ProxyJump alt
    Host db
      ProxyJump existing
    Host gateway alt
      HostName gateway.example
    Host existing
      HostName gw.example
    Host other
      HostName gw.example
      Port 2200`
    const plan = planSshConfigImport(parseSshConfig(text), [saved], { hasAgent: false })
    expect(plan.additions.map((h) => h.label)).toEqual(['app', 'db', 'gateway', 'other'])
    expect(plan.additions[0].jumpHostId).toBe(plan.additions[2].id)
    expect(plan.additions[1].jumpHostId).toBe(saved.id)
    expect(plan.skipped).toBe(2)
    expect(plan.detail).toContain('Skipped duplicates (2) — alt, existing')
    expect(plan.detail).not.toContain('Patterns')
  })

  it('lists patterns and unsupported names without exposing directive values or saving commands', () => {
    const text = `Host *.corp !excluded
      User ops
      SetEnv TOKEN=secret-env
    Host dev.corp
      IdentityFile ~/.ssh/secret-path
      ProxyCommand run secret-argument
    Match exec "check secret-match"
      User ignored`
    const plan = planSshConfigImport(parseSshConfig(text), [], { hasAgent: false })
    expect(plan.additions).toHaveLength(1)
    expect(plan.additions[0].username).toBe('ops')
    expect(plan.detail).toContain('*.corp, !excluded')
    expect(plan.detail).toContain('SetEnv, ProxyCommand, Match')
    expect(plan.detail).not.toContain('secret-')
    expect(plan.additions[0].notes).not.toContain('secret-argument')
  })

  it('reports invalid aliases and limits long previews', () => {
    const text = 'Host a b c d e f g\nHost broken\n  HostName invalid/name'
    const plan = planSshConfigImport(parseSshConfig(text), [], { hasAgent: false })
    expect(plan.additions).toHaveLength(7)
    expect(plan.skipped).toBe(1)
    expect(plan.detail).toContain('and 2 more')
    expect(plan.detail).toContain('Skipped invalid hosts (1) — broken')
  })

  it('prefers the agent when one is running', () => {
    const hosts = hostsFromSshConfig(parseSshConfig('Host a\n  HostName a.example\n', '/x'), { hasAgent: true })
    expect(hosts[0].auth).toMatchObject({ method: 'agent', agent: 'system' })
  })
})

describe('agent forwarding setting', () => {
  it('imports ForwardAgent yes, first match wins, off otherwise', () => {
    const text = `
Host git
  HostName git.example
  ForwardAgent yes
Host plain
  HostName plain.example
Host *
  ForwardAgent no
`
    const hosts = hostsFromSshConfig(parseSshConfig(text, '/x'), { hasAgent: true })
    expect(hosts.find((h) => h.label === 'git')?.forwardAgent).toBe(true)
    expect(hosts.find((h) => h.label === 'plain')?.forwardAgent).toBe(false)
  })

  it('is off for hosts saved or synced before the setting existed', () => {
    const old = { id: 'x', hostname: 'old.example', port: 22, username: '', auth: undefined } as never
    expect(sanitizeHost(old).forwardAgent).toBe(false)
    expect(sanitizeHost({ ...(old as object), forwardAgent: 'yes' } as never).forwardAgent).toBe(false)
    expect(sanitizeHost({ ...(old as object), forwardAgent: true } as never).forwardAgent).toBe(true)
  })
})

describe('favourite hosts', () => {
  it('keep the star when saved or synced, and older hosts start without one', () => {
    const old = { id: 'x', hostname: 'old.example', port: 22, username: '', auth: undefined } as never
    expect(sanitizeHost(old).favorite).toBe(false)
    expect(sanitizeHost({ ...(old as object), favorite: true } as never).favorite).toBe(true)
    expect(sanitizeHost({ ...(old as object), favorite: 'yes' } as never).favorite).toBe(false)
  })
})

describe('Proton Pass item extraction', () => {
  it('reads login passwords', () => {
    const view = { item: { content: { title: 't', content: { Login: { username: 'u', password: 'pw1', urls: [] } }, extra_fields: [] } } }
    expect(extractPassword(view)).toBe('pw1')
  })

  it('falls back to a hidden custom field', () => {
    const view = { item: { content: { content: { Custom: {} }, extra_fields: [{ name: 'note', content: { Text: 'x' } }, { name: 'Password', content: { Hidden: 'pw2' } }] } } }
    expect(extractPassword(view)).toBe('pw2')
  })

  it('reads SSH keys and a passphrase field', () => {
    const view = {
      item: {
        content: {
          content: {
            SshKey: {
              private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\n...',
              public_key: 'ssh-ed25519 AAAA',
              sections: [{ section_name: 'Extra', section_fields: [{ name: 'Passphrase', content: { Hidden: 'pp' } }] }]
            }
          },
          extra_fields: []
        }
      }
    }
    const k = extractSshKey(view)
    expect(k.privateKey).toContain('BEGIN OPENSSH')
    expect(k.passphrase).toBe('pp')
  })

  it('rejects non-key items', () => {
    expect(() => extractSshKey({ item: { content: { content: { Login: {} } } } })).toThrow(/not an SSH key/)
  })
})

describe('~/.ssh/config port forwards', () => {
  it('imports LocalForward, RemoteForward and DynamicForward lines', async () => {
    const { hostsFromSshConfig, parseSshConfig } = await import('../src/main/sshconfig')
    const cfg = `Host dev
  HostName dev.example
  LocalForward 5432 db.internal:5432
  LocalForward 0.0.0.0:8080 localhost:80
  RemoteForward 9000 localhost:3000
  DynamicForward 1080
  LocalForward garbage
`
    const [h] = hostsFromSshConfig(parseSshConfig(cfg, '/x'), { hasAgent: false })
    expect(h.forwards.map(({ id: _id, ...f }) => f)).toEqual([
      { type: 'local', label: '', bindAddress: '127.0.0.1', bindPort: 5432, destHost: 'db.internal', destPort: 5432, autoStart: true },
      { type: 'local', label: '', bindAddress: '0.0.0.0', bindPort: 8080, destHost: 'localhost', destPort: 80, autoStart: true },
      { type: 'remote', label: '', bindAddress: '127.0.0.1', bindPort: 9000, destHost: 'localhost', destPort: 3000, autoStart: true },
      { type: 'dynamic', label: '', bindAddress: '127.0.0.1', bindPort: 1080, destHost: '', destPort: 0, autoStart: true }
    ])
  })
})

describe('SSH config import compatibility', () => {
  it('ignores trailing comments on aliases and ports', () => {
    const cfg = 'Host dev # development server\n  Port 2200 # nonstandard\n'
    const hosts = hostsFromSshConfig(parseSshConfig(cfg), { hasAgent: false })
    expect(hosts.map((h) => [h.label, h.port])).toEqual([['dev', 2200]])
  })

  it('honours IdentityAgent none when an agent is running', () => {
    const cfg = 'Host dev\n  IdentityAgent none\n'
    const [host] = hostsFromSshConfig(parseSshConfig(cfg), { hasAgent: true })
    expect(host.auth.method).toBe('password')
    const [keyHost] = hostsFromSshConfig(parseSshConfig(cfg), { hasAgent: true, defaultKey: '~/.ssh/id_ed25519' })
    expect(keyHost.auth).toMatchObject({ method: 'key', key: { path: '~/.ssh/id_ed25519' } })
  })

  it('preserves # in values, quoted paths and escaped spaces while ignoring comments', () => {
    const cfg = [
      'Host web',
      '  HostName web.example # front end',
      '  User=deploy#blue  # account',
      '  IdentityFile "C:\\Keys\\my #1 key" # keep the hash',
      'Host db',
      '  IdentityFile ~/.ssh/db\\ #2 # another comment',
      "  IdentityAgent 'my #socket'",
      'Host other',
      "  IdentityFile '~/keys/my #3 key'"
    ].join('\n')
    const [web, db, other] = hostsFromSshConfig(parseSshConfig(cfg), { hasAgent: true })
    expect(web).toMatchObject({ hostname: 'web.example', username: 'deploy#blue', auth: { key: { path: 'C:\\Keys\\my #1 key' } } })
    expect(db.auth.key).toMatchObject({ path: '~/.ssh/db #2' })
    expect(other.auth.key).toMatchObject({ path: '~/keys/my #3 key' })
  })

  it('does not choose a default key when both key files and the agent are disabled', () => {
    const cfg = 'Host dev\n IdentityFile none\n IdentityAgent NONE\n ProxyJump none'
    const [host] = hostsFromSshConfig(parseSshConfig(cfg), { hasAgent: true, defaultKey: 'key' })
    expect(host.auth.method).toBe('password')
    expect(host.notes).toBe('')
  })
})
