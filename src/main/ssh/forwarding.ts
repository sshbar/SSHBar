import { connect as netConnect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import type { Client, ClientChannel } from 'ssh2'
import type { ForwardState, PortForward } from '../../shared/types'

/**
 * Port forwarding over one SSH connection:
 *  - local   (-L): listen here, connect from the server to destHost:destPort
 *  - remote  (-R): the server listens, connections come back to destHost:destPort reachable from here
 *  - dynamic (-D): a SOCKS5 proxy here; every request is opened from the server
 */

interface Runtime {
  state: ForwardState
  server?: Server
  /** remote forwards: the address/port the server bound */
  remoteBind?: { address: string; port: number }
  sockets: Set<Socket>
}

function pipeBoth(a: Socket, b: ClientChannel): void {
  a.pipe(b).pipe(a)
  const end = (): void => {
    a.destroy()
    b.destroy()
  }
  a.on('error', end).on('close', end)
  b.on('error', end).on('close', end)
}

export class ForwardManager {
  private runtimes = new Map<string, Runtime>()
  private tcpHandlerInstalled = false
  private disposed = false

  constructor(
    private client: Client,
    private onChange: (states: ForwardState[]) => void
  ) {}

  list(): ForwardState[] {
    return [...this.runtimes.values()].map((r) => ({ ...r.state }))
  }

  private changed(): void {
    this.onChange(this.list())
  }

  private openFromServer(src: Socket, host: string, port: number): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      this.client.forwardOut(src.remoteAddress ?? '127.0.0.1', src.remotePort ?? 0, host, port, (err, ch) => (err ? reject(err) : resolve(ch)))
    })
  }

  async start(fwd: PortForward): Promise<ForwardState> {
    this.stop(fwd.id)
    const rt: Runtime = { state: { id: fwd.id, forward: fwd, status: 'starting', connections: 0 }, sockets: new Set() }
    this.runtimes.set(fwd.id, rt)
    this.changed()
    try {
      if (fwd.type === 'remote') await this.startRemote(rt)
      else await this.startListener(rt)
      if (this.runtimes.get(fwd.id) !== rt) {
        // stopped while starting: tear down the newly opened listener/bind immediately
        this.release(rt)
        return { ...rt.state, status: 'error', error: 'Stopped' }
      }
      rt.state.status = 'active'
    } catch (e) {
      if (this.runtimes.get(fwd.id) !== rt) return { ...rt.state, status: 'error', error: 'Stopped' }
      rt.state.status = 'error'
      rt.state.error = friendly(e as NodeJS.ErrnoException, fwd)
      rt.server?.close()
    }
    this.changed()
    return { ...rt.state }
  }

  stop(id: string): void {
    const rt = this.runtimes.get(id)
    if (!rt) return
    this.runtimes.delete(id)
    this.release(rt)
    this.changed()
  }

  private release(rt: Runtime): void {
    rt.server?.close()
    for (const s of rt.sockets) s.destroy()
    if (!this.disposed && rt.remoteBind) {
      try {
        this.client.unforwardIn(rt.remoteBind.address, rt.remoteBind.port, () => undefined)
      } catch {
        // A manual stop can race the transport closing. The server reclaims its binds on disconnect.
      }
    }
  }

  /** The session is ending. Release local resources without sending SSH requests on a dead socket. */
  dispose(): void {
    this.disposed = true
    if (!this.runtimes.size) return
    for (const rt of this.runtimes.values()) this.release(rt)
    this.runtimes.clear()
    this.changed()
  }

  private track(rt: Runtime, sock: Socket): void {
    rt.sockets.add(sock)
    rt.state.connections = rt.sockets.size
    this.changed()
    sock.on('close', () => {
      rt.sockets.delete(sock)
      rt.state.connections = rt.sockets.size
      if (this.runtimes.get(rt.state.id) === rt) this.changed()
    })
  }

  // ----- local & dynamic: a listener on this machine -----

  private startListener(rt: Runtime): Promise<void> {
    const fwd = rt.state.forward
    const server = createServer((sock) => {
      this.track(rt, sock)
      sock.on('error', () => sock.destroy())
      if (fwd.type === 'local') {
        sock.pause()
        this.openFromServer(sock, fwd.destHost, fwd.destPort).then(
          (ch) => {
            if (sock.destroyed || sock.closed) {
              ch.destroy()
              return
            }
            pipeBoth(sock, ch)
            sock.resume()
          },
          () => sock.destroy()
        )
      } else {
        this.socks5(sock)
      }
    })
    rt.server = server
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(fwd.bindPort, fwd.bindAddress || '127.0.0.1', () => {
        server.off('error', reject)
        server.on('error', () => undefined)
        rt.state.boundPort = (server.address() as AddressInfo).port
        resolve()
      })
    })
  }

  /** Minimal SOCKS5 (RFC 1928): no authentication, CONNECT only; names are resolved on the server. */
  private socks5(sock: Socket): void {
    const MAX_HANDSHAKE_BYTES = 1024
    let buf = Buffer.alloc(0)
    let stage: 'greeting' | 'request' | 'done' = 'greeting'
    const timer = setTimeout(() => sock.destroy(), 15_000)
    const doneHandshake = (): void => {
      clearTimeout(timer)
      stage = 'done'
      sock.off('data', onData)
    }
    sock.once('close', () => clearTimeout(timer))
    const fail = (code: number): void => {
      doneHandshake()
      sock.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]))
    }
    const onData = (chunk: Buffer): void => {
      if (stage === 'done') return
      if (buf.length + chunk.length > MAX_HANDSHAKE_BYTES) {
        doneHandshake()
        sock.destroy()
        return
      }
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2) return
        const n = buf[1]
        if (buf[0] !== 5) {
          doneHandshake()
          return void sock.destroy()
        }
        if (buf.length < 2 + n) return
        const methods = buf.subarray(2, 2 + n)
        buf = buf.subarray(2 + n)
        if (!methods.includes(0)) {
          doneHandshake()
          sock.end(Buffer.from([5, 0xff]))
          return
        }
        sock.write(Buffer.from([5, 0]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 5) return
        const [ver, cmd, , atyp] = buf
        if (ver !== 5) {
          doneHandshake()
          return void sock.destroy()
        }
        let host: string
        let off: number
        if (atyp === 1) {
          if (buf.length < 10) return
          host = [...buf.subarray(4, 8)].join('.')
          off = 8
        } else if (atyp === 3) {
          const len = buf[4]
          if (buf.length < 5 + len + 2) return
          host = buf.subarray(5, 5 + len).toString('utf8')
          off = 5 + len
        } else if (atyp === 4) {
          if (buf.length < 22) return
          const b = buf.subarray(4, 20)
          host = Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':')
          off = 20
        } else {
          return fail(8) // address type not supported
        }
        const port = buf.readUInt16BE(off)
        const rest = buf.subarray(off + 2)
        doneHandshake()
        if (cmd !== 1) return fail(7) // command not supported
        sock.pause()
        this.openFromServer(sock, host, port).then(
          (ch) => {
            if (sock.destroyed || sock.closed) {
              ch.destroy()
              return
            }
            sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
            if (rest.length) ch.write(rest)
            pipeBoth(sock, ch)
            sock.resume()
          },
          (err: Error) => fail(/refused/i.test(err.message) ? 5 : /unreachable|resolve|not known/i.test(err.message) ? 4 : 1)
        )
      }
    }
    sock.on('data', onData)
  }

  // ----- remote: the server listens -----

  private installTcpHandler(): void {
    if (this.tcpHandlerInstalled) return
    this.tcpHandlerInstalled = true
    this.client.on('tcp connection', (info, accept, reject) => {
      const wildcard = (a: string): boolean => !a || a === '0.0.0.0' || a === '::' || a === '*'
      const candidates = [...this.runtimes.values()].filter(
        (r) => r.remoteBind && r.remoteBind.port === info.destPort && r.state.status === 'active'
      )
      const rt =
        candidates.find((r) => r.remoteBind!.address === info.destIP) ??
        candidates.find((r) => wildcard(r.remoteBind!.address)) ??
        candidates[0]
      if (!rt) return reject()
      const fwd = rt.state.forward
      const local = netConnect({ host: fwd.destHost || '127.0.0.1', port: fwd.destPort })
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject()
          local.destroy()
        }
      }, 15_000)
      this.track(rt, local)
      const onError = (): void => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject()
        }
        local.destroy()
      }
      local.once('error', onError)
      local.once('connect', () => {
        clearTimeout(timer)
        local.off('error', onError)
        if (settled) return
        settled = true
        if (this.runtimes.get(rt.state.id) !== rt || rt.state.status !== 'active') {
          reject()
          local.destroy()
          return
        }
        const ch = accept()
        pipeBoth(local, ch)
      })
    })
  }

  private startRemote(rt: Runtime): Promise<void> {
    const fwd = rt.state.forward
    this.installTcpHandler()
    const address = fwd.bindAddress || '127.0.0.1'
    return new Promise((resolve, reject) => {
      this.client.forwardIn(address, fwd.bindPort, (err, port) => {
        if (err) return reject(err)
        const bound = fwd.bindPort || port
        rt.remoteBind = { address, port: bound }
        rt.state.boundPort = bound
        resolve()
      })
    })
  }
}

function friendly(e: NodeJS.ErrnoException, fwd: PortForward): string {
  if (e.code === 'EADDRINUSE') return `Port ${fwd.bindPort} is already in use on this computer`
  if (e.code === 'EACCES') return `Not allowed to listen on port ${fwd.bindPort} (ports below 1024 need admin rights)`
  if (e.code === 'EADDRNOTAVAIL') return `${fwd.bindAddress} is not an address of this computer`
  if (fwd.type === 'remote' && /request failed|prohibited/i.test(e.message)) {
    return `The server refused to listen on ${fwd.bindAddress || '127.0.0.1'}:${fwd.bindPort} (port in use, or AllowTcpForwarding/GatewayPorts disabled)`
  }
  return e.message
}
