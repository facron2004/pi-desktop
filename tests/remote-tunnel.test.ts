import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CloudflareTunnel, parseTunnelOrigin, type TunnelChild } from '../src/main/remote-tunnel'

class FakeStream {
  private listeners: ((chunk: Buffer | string) => void)[] = []

  on(event: 'data', listener: (chunk: Buffer | string) => void): void {
    if (event === 'data') this.listeners.push(listener)
  }

  push(text: string): void {
    for (const listener of this.listeners) listener(text)
  }
}

class FakeChild implements TunnelChild {
  pid = 4242
  stdout = new FakeStream()
  stderr = new FakeStream()
  private handlers = new Map<string, ((...args: never[]) => void)[]>()

  on(event: string, listener: (...args: never[]) => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(listener)
    this.handlers.set(event, list)
  }

  kill(): boolean {
    return true
  }

  emitExit(code: number | null): void {
    for (const listener of this.handlers.get('exit') ?? []) {
      ;(listener as (code: number | null, signal: string | null) => void)(code, null)
    }
  }

  emitError(error: Error): void {
    for (const listener of this.handlers.get('error') ?? []) {
      ;(listener as (error: Error) => void)(error)
    }
  }
}

function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) {
        resolve()
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('the condition did not become true'))
        return
      }
      setTimeout(tick, 5)
    }
    tick()
  })
}

test('a quick tunnel origin is read from a line, or from a line split across chunks', () => {
  assert.equal(
    parseTunnelOrigin('INF |  https://brave-lamp-train.trycloudflare.com  |'),
    'https://brave-lamp-train.trycloudflare.com'
  )
  assert.equal(parseTunnelOrigin('no address here'), undefined)

  const child = new FakeChild()
  const tunnel = new CloudflareTunnel({ spawnProcess: () => child, startTimeoutMs: 500 })
  return (async () => {
    await tunnel.start(7317)
    child.stderr.push('INF Requesting new quick Tunnel on trycloudflare.com...\n')
    child.stderr.push('INF |  https://quiet-river-stone.try')
    child.stderr.push('cloudflare.com  |\n')
    await waitFor(() => tunnel.status().state === 'running')
    assert.deepEqual(tunnel.status(), {
      state: 'running',
      url: 'https://quiet-river-stone.trycloudflare.com'
    })
    await tunnel.stop()
    assert.equal(tunnel.status().state, 'off')
  })()
})

test('a process that exits before naming an origin is an error, not a half-on tunnel', async () => {
  const child = new FakeChild()
  const tunnel = new CloudflareTunnel({ spawnProcess: () => child, startTimeoutMs: 500 })
  await tunnel.start(7317)
  child.emitExit(1)
  assert.equal(tunnel.status().state, 'error')
  assert.match(tunnel.status().error ?? '', /exited before it was ready/)
})

test('an origin that never arrives times out, and the process is killed', async () => {
  const child = new FakeChild()
  const killed: TunnelChild[] = []
  const tunnel = new CloudflareTunnel({
    spawnProcess: () => child,
    killProcess: (process) => killed.push(process),
    startTimeoutMs: 20
  })
  await tunnel.start(7317)
  await waitFor(() => tunnel.status().state === 'error')
  assert.match(tunnel.status().error ?? '', /did not report an address in time/)
  assert.deepEqual(killed, [child])
})

test('a missing cloudflared is reported as the installation it needs', async () => {
  const tunnel = new CloudflareTunnel({
    spawnProcess: () => {
      const error = new Error('spawn cloudflared ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    }
  })
  await tunnel.start(7317)
  assert.equal(tunnel.status().state, 'error')
  assert.match(tunnel.status().error ?? '', /not installed/)
})

test('stopping the tunnel makes late output from the old process inert', async () => {
  const first = new FakeChild()
  const second = new FakeChild()
  const children = [first, second]
  const tunnel = new CloudflareTunnel({
    spawnProcess: () => children.shift() as FakeChild,
    startTimeoutMs: 500
  })
  await tunnel.start(7317)
  first.stderr.push('INF |  https://first-name.trycloudflare.com  |')
  await waitFor(() => tunnel.status().url === 'https://first-name.trycloudflare.com')

  await tunnel.stop()
  first.stderr.push('INF |  https://ghost-name.trycloudflare.com  |')
  assert.equal(tunnel.status().state, 'off')

  await tunnel.start(7317)
  assert.equal(tunnel.status().state, 'starting')
  second.stderr.push('INF |  https://second-name.trycloudflare.com  |')
  await waitFor(() => tunnel.status().state === 'running')
  assert.equal(tunnel.status().url, 'https://second-name.trycloudflare.com')
})
