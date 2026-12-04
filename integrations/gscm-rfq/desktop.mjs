import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, createWebSocketStream } from 'ws'

export function relay(a, b, onClose) {
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    a.destroy()
    b.destroy()
    onClose?.()
  }
  for (const side of [a, b]) {
    side.on('error', close)
    side.once('close', close)
  }
  a.pipe(b).pipe(a)
}

export function workerDesktop() {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let active
  return {
    upgrade(req, socket, head) {
      if (active) return socket.destroy()
      server.handleUpgrade(req, socket, head, ws => {
        active = ws
        ws.once('error', () => ws.terminate())
        ws.once('close', () => { active = undefined })
        void connectDisplay(ws).catch(() => ws.terminate())
      })
    },
    close() { active?.terminate(); server.close() },
  }
}

// x11vnc uses only an already connected private file descriptor. There is no
// VNC port that another process in the shared container could connect to.
async function connectDisplay(ws) {
  const dir = await mkdtemp(join(tmpdir(), 'gscm-vnc-'))
  const listener = createServer({ pauseOnConnect: true })
  let vnc
  let peer
  let child
  let running = false
  const stop = () => { vnc?.destroy(); child?.kill() }
  ws.once('close', stop)
  try {
    const path = join(dir, 'stream')
    listener.listen(path)
    await once(listener, 'listening')
    if (ws.readyState !== ws.OPEN) return
    const connection = once(listener, 'connection')
    vnc = connect(path)
    const [[incoming]] = await Promise.all([connection, once(vnc, 'connect')])
    peer = incoming
    if (ws.readyState !== ws.OPEN) return
    child = spawn('x11vnc', ['-inetd', '-nopw', '-noremote', '-nocmds', '-nosel', '-add_keysyms'],
      { stdio: [peer, peer, 'ignore'] })
    child.once('error', stop)
    child.once('exit', () => ws.terminate())
    relay(createWebSocketStream(ws), vnc, stop)
    running = true
  } finally {
    peer?.destroy()
    listener.close()
    await rm(dir, { recursive: true, force: true })
    if (!running) stop()
  }
}
