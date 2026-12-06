// Smoke test that needs no Docker: drives the built app against an SSH server running inside this
// process (key login, agent-forwarding request, dropped connections, a server that goes away and comes back)
// and screenshots each step. Used on the macOS release runner, where Docker isn't available.
//   npx electron-vite build && npx electron scripts/smoke-quick.cjs [output dir]
const { app } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'sshbar-smoke-'))
fs.mkdirSync(out, { recursive: true })
const { Server, utils } = require('ssh2')

const log = (...a) => console.log('[ui]', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- a tiny SSH server: key login, an echoing shell, records agent-forwarding requests ----
const hostKey = utils.generateKeyPairSync('ed25519')
const userKey = utils.generateKeyPairSync('ed25519')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshbar-ui-'))
const keyFile = path.join(dataDir, 'id_test')
fs.writeFileSync(keyFile, userKey.private, { mode: 0o600 })
const allowedPub = utils.parseKey(userKey.public)

const state = { agentRequests: 0, clients: new Set() }
let server
let port = 0
function startServer() {
  server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    state.clients.add(client)
    client.on('close', () => state.clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && ctx.key.algo === allowedPub.type && ctx.key.data.equals(allowedPub.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept()
        return allowedPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject()
      }
      ctx.reject(['publickey'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('pty', (a) => a && a())
        session.on('env', (a) => a && a())
        session.on('auth-agent', (a) => {
          state.agentRequests++
          a && a()
        })
        session.on('exec', (a) => {
          const s = a()
          s.exit(1)
          s.end()
        })
        session.on('shell', (a) => {
          const s = a()
          s.write('Welcome to the test server\r\n$ ')
          s.on('data', (d) => {
            const t = d.toString()
            s.write(t.replace(/\r/g, '\r\n$ '))
          })
        })
      })
    })
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    port = server.address().port
    resolve()
  }))
}
function stopServer() {
  return new Promise((resolve) => {
    for (const c of state.clients) c.end()
    server.close(() => resolve())
  })
}

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code)
    const shot = async (name) => {
      const img = await win.webContents.capturePage()
      fs.writeFileSync(path.join(out, name + '.png'), img.toPNG())
      log('saved', name)
    }
    const waitFor = async (expr, ms = 10000) => {
      const t = Date.now()
      while (!(await js(`!!(${expr})`))) {
        if (Date.now() - t > ms) throw new Error('timeout waiting for ' + expr)
        await sleep(100)
      }
    }
    const termText = () => js(`[...document.querySelectorAll('.session')].find(s => s.style.display !== 'none')?.querySelector('.xterm-rows')?.textContent || ''`)
    try {
      win.setSize(1300, 820)
      await waitFor(`document.querySelector('.host-card')`)

      // 1. connect (trust the host key); agent forwarding is requested for the shell
      await js(`document.querySelector('.host-card .btn.primary').click()`)
      await waitFor(`[...document.querySelectorAll('.modal .btn')].some(b => /Trust/.test(b.textContent))`)
      await js(`[...document.querySelectorAll('.modal .btn')].find(b => /Trust/.test(b.textContent)).click()`)
      await waitFor(`document.querySelector('.tab.on .dot-connected')`, 15000)
      await sleep(500)
      win.webContents.focus()
      for (const ch of 'echo before-the-drop\r') win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(500)
      log('agent forwarding requests seen by the server:', state.agentRequests)
      if (state.agentRequests < 1) throw new Error('agent forwarding was not requested')
      await shot('1-connected')

      // 2. the server drops the connection but keeps listening: reconnects by itself in the same tab
      const tabsBefore = await js(`document.querySelectorAll('.tab').length`)
      for (const c of state.clients) c.end()
      await waitFor(`/Connection lost/.test(document.body.textContent)`, 8000)
      await shot('2-connection-lost')
      await waitFor(`document.querySelector('.tab.on .dot-connected')`, 15000)
      await sleep(600)
      const t2 = await termText()
      const tabsAfter = await js(`document.querySelectorAll('.tab').length`)
      log('scrollback kept:', t2.includes('before-the-drop'), '| notices:', /Connection lost/.test(t2), /Reconnecting/.test(t2), '| tabs', tabsBefore, '->', tabsAfter)
      if (!t2.includes('before-the-drop')) throw new Error('scrollback was lost on reconnect')
      if (tabsAfter !== tabsBefore) throw new Error('reconnect opened a new tab')
      await shot('3-reconnected')

      // 3. the server goes away for a while: retries count up, then it comes back
      await stopServer()
      await waitFor(`/attempt 2/.test(document.body.textContent)`, 15000)
      await shot('4-retrying')
      await startServer()
      await waitFor(`document.querySelector('.tab.on .dot-connected')`, 20000)
      await sleep(400)
      await shot('5-back')
      log('agent forwarding requests seen by the server (all connections):', state.agentRequests)

      // 4. settings and host editor
      await js(`[...document.querySelectorAll('.rail-btn')].find(b => /Settings/.test(b.textContent)).click()`)
      await sleep(600)
      await js(`[...document.querySelectorAll('label.check')].find(l => /Reconnect by itself/.test(l.textContent)).scrollIntoView({ block: 'center' })`)
      await sleep(300)
      await shot('6-settings-reconnect')
      await js(`[...document.querySelectorAll('h2, h3, .section-title, div')].find(e => e.textContent === 'Editing remote files')?.scrollIntoView({ block: 'start' })`)
      await sleep(300)
      await shot('7-settings-editor')
      await js(`document.querySelectorAll('.rail-btn')[0].click()`)
      await sleep(300)
      await js(`[...document.querySelectorAll('.host-card button')].find(b => b.title && /Edit/.test(b.title))?.click()`)
      await waitFor(`document.querySelector('.modal')`)
      await js(`[...document.querySelectorAll('.modal label.check')].find(l => /Forward my SSH agent/.test(l.textContent))?.scrollIntoView({ block: 'center' })`)
      await sleep(300)
      await shot('8-host-editor')
      log('OK', out)
    } catch (e) {
      log('FAILED', e.message)
      await shot('error').catch(() => {})
      process.exitCode = 1
    } finally {
      setTimeout(() => app.exit(process.exitCode || 0), 300)
    }
  })
})

// The app must load right away (before Electron is ready); the server only has to listen before the first click.
port = 20000 + Math.floor(Math.random() * 20000)
{
  const now = Date.now()
  fs.writeFileSync(path.join(dataDir, 'hosts.json'), JSON.stringify({
    version: 1, deleted: {},
    hosts: [{
      id: 'h-test', label: 'test-server', group: 'Lab', hostname: '127.0.0.1', port, username: 'tester',
      auth: { method: 'key', password: { source: 'prompt' }, key: { source: 'file', path: keyFile }, passphrase: { source: 'prompt' }, agent: 'system', agentSocket: '' },
      jumpHostId: '', forwards: [], forwardAgent: true, tags: [], notes: '', createdAt: now, updatedAt: now
    }]
  }))
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ checkForUpdates: false }))
  process.env.SSHBAR_DATA_DIR = dataDir
}
startServer().then(() => log('server on port', port, 'data', dataDir))
require('../out/main/index.js')
