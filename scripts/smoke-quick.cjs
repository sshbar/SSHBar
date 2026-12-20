// Smoke test that needs no Docker: drives the built app against an SSH server running inside this
// process (key login, agent-forwarding request, dropped connections, a server that goes away and comes back)
// and screenshots each step. Also the terminal's right-click menu and the "close this tab?" / "quit?"
// questions. Used on the macOS release runner, where Docker isn't available.
//   npx electron-vite build && npx electron scripts/smoke-quick.cjs [output dir]
const { app, clipboard, dialog, Menu } = require('electron')

// Native menus and message boxes are drawn by the OS, out of reach of the page: keep hold of the
// menu to pick an item from it, and answer message boxes from the test.
let lastMenu = null
const popup = Menu.prototype.popup
Menu.prototype.popup = function (opts) {
  lastMenu = this
  return popup.call(this, opts)
}
const boxes = []
const boxAnswers = []
dialog.showMessageBox = async (...args) => {
  const o = args.find((a) => a && Array.isArray(a.buttons))
  boxes.push(o)
  return { response: boxAnswers.shift() ?? o.cancelId ?? 1, checkboxChecked: false }
}
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'sshbar-smoke-'))
fs.mkdirSync(out, { recursive: true })
const { Server, utils } = require('ssh2')

const log = (...a) => console.log('[ui]', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- a tiny SSH server: key login, an echoing shell, records agent-forwarding requests ----
// ssh2 drops a leading zero byte from the public key about 1 time in 256 and writes a key its own
// parser rejects ("Malformed OpenSSH private key"): keep generating until the key reads back.
const goodKeyPair = () => {
  for (;;) {
    const kp = utils.generateKeyPairSync('ed25519')
    if (!(utils.parseKey(kp.private) instanceof Error)) return kp
  }
}
const hostKey = goodKeyPair()
const userKey = goodKeyPair()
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

      // 4. right-click in the terminal opens the menu; Paste from it reaches the shell
      clipboard.writeText('pasted-from-the-menu')
      const at = await js(`(() => { const b = document.querySelector('.session:not([style*="none"]) .xterm-screen').getBoundingClientRect(); return { x: Math.round(b.left + 200), y: Math.round(b.top + 40) } })()`)
      lastMenu = null
      win.webContents.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'right', clickCount: 1 })
      win.webContents.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'right', clickCount: 1 })
      const t0 = Date.now()
      while (!lastMenu && Date.now() - t0 < 5000) await sleep(100)
      if (!lastMenu) throw new Error('right-click did not open a menu')
      const items = lastMenu.items.filter((i) => i.type !== 'separator').map((i) => i.label)
      log('menu:', items.join(' | '))
      for (const want of ['Copy', 'Paste', 'Select all', 'Find…', 'Snippets…', 'Clear scrollback']) {
        if (!items.includes(want)) throw new Error('menu is missing ' + want)
      }
      const paste = lastMenu.items.find((i) => i.label === 'Paste')
      if (!paste.enabled) throw new Error('Paste is disabled although the clipboard has text')
      lastMenu.closePopup(win)
      paste.click()
      await waitFor(`/pasted-from-the-menu/.test([...document.querySelectorAll('.session')].find(s => s.style.display !== 'none').querySelector('.xterm-rows').textContent)`, 5000)

      // 5. closing or disconnecting a connected tab asks first, with Cancel focused
      await js(`document.querySelector('.tab.on .tab-close').click()`)
      await waitFor(`/^Close /.test(document.querySelector('.modal h2, .modal .modal-title, .modal header')?.textContent || document.querySelector('.modal')?.textContent || '')`, 3000)
      const focused = await js(`document.activeElement?.textContent`)
      if (focused !== 'Cancel') throw new Error('the close question should start on Cancel, not ' + focused)
      await shot('9-close-question')
      await js(`[...document.querySelectorAll('.modal .btn')].find(b => b.textContent === 'Cancel').click()`)
      await sleep(300)
      if (!(await js(`!!document.querySelector('.tab.on .dot-connected')`))) throw new Error('Cancel did not keep the tab connected')
      await js(`[...document.querySelectorAll('.session-toolbar .btn')].find(b => /Disconnect/.test(b.textContent)).click()`)
      await waitFor(`document.querySelector('.modal')`, 3000)
      await js(`[...document.querySelectorAll('.modal .btn')].find(b => b.textContent === 'Cancel').click()`)
      await sleep(300)
      if (!(await js(`!!document.querySelector('.tab.on .dot-connected')`))) throw new Error('Cancel did not keep the session connected')

      // 6. quitting with a connection open asks; Cancel keeps everything running
      boxes.length = 0
      boxAnswers.push(1)
      if (process.platform === 'darwin') app.quit() // Cmd+Q
      else win.close() // the window's close button
      const t1 = Date.now()
      while (!boxes.length && Date.now() - t1 < 5000) await sleep(100)
      if (!boxes.length) throw new Error('quitting with a connection open did not ask')
      log('quit question:', boxes[0].message)
      await sleep(500)
      if (win.isDestroyed() || !(await js(`!!document.querySelector('.tab.on .dot-connected')`))) throw new Error('Cancel did not keep SSHbar running')

      // 7. settings and host editor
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
