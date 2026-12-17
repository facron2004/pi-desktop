import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import path from 'node:path'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import {
  MAX_RPC_QUEUED_WRITE_BYTES,
  MAX_RPC_RECORD_BYTES,
  MAX_RPC_STDERR_TAIL_BYTES,
  PiRpcClient,
  PiRpcCommandError,
  isPreSendRpcError,
  isRpcCommandError
} from '../src/main/pi/rpc-client'

const echo = String.raw`
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const command = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (command.type === 'wait') continue;
    const line = JSON.stringify({ type: 'response', id: command.id, success: true, data: command.value }) + '\r\n';
    const bytes = Buffer.from(line);
    setTimeout(() => {
      for (const byte of bytes) process.stdout.write(Buffer.from([byte]));
    }, command.delay || 0);
  }
});`

function clientFor(code = echo): PiRpcClient {
  const client = new PiRpcClient({ command: process.execPath, args: ['-e', code], cwd: process.cwd() })
  client.on('error', () => {})
  client.start()
  return client
}

test('overlapping bash updates use the matching inline id while replies retain wire ids', async () => {
  const client = clientFor(String.raw`
    let data = ''
    process.stdin.on('data', chunk => {
      data += chunk
      const lines = data.split('\n')
      if (lines.length < 3) return
      for (const line of lines.slice(0, 2).reverse()) {
        const { id } = JSON.parse(line)
        process.stdout.write(JSON.stringify({ type: 'bash_execution_update', id, delta: id }) + '\n')
        process.stdout.write(JSON.stringify({ type: 'response', id, success: true, data: id }) + '\n')
      }
    })
  `)
  const updates: string[] = []
  client.on('event', event => updates.push(event.id))
  try {
    const replies = await Promise.all(['a', 'b'].map(key =>
      client.request({ type: 'bash' }, 5000, undefined, 'inline-bash-' + key)))
    assert.deepEqual(replies, ['pi-1', 'pi-2'])
    assert.deepEqual(updates, ['inline-bash-b', 'inline-bash-a'])
  } finally {
    await client.stop()
  }
})

test('RPC preserves fragmented UTF-8, Unicode line separators and out-of-order responses', async () => {
  const client = clientFor()
  try {
    const text = 'first\u2028second\u2029中文'
    const slow = client.request({ type: 'echo', value: text, delay: 40 })
    const fast = client.request({ type: 'echo', value: 'fast' })
    assert.equal(await fast, 'fast')
    assert.equal(await slow, text)
  } finally {
    await client.stop()
  }
})

test('RPC reports invalid event records and continues through the next response', async () => {
  const invalid = ['null', '[]', '{}', '42', '{"type":3}']
  const stream = [...invalid, '{"type":"extension_event"}'].join('\n') + '\n'
  const client = clientFor(`process.stdout.write(${JSON.stringify(stream)});\n${echo}`)
  const warnings: string[] = []
  const events: unknown[] = []
  client.on('protocol-error', ({ line }) => warnings.push(line))
  client.on('event', event => events.push(event))
  try {
    assert.equal(await client.request({ type: 'echo', value: 'ready' }), 'ready')
    assert.deepEqual(warnings, invalid)
    assert.deepEqual(events, [{ type: 'extension_event' }])
  } finally {
    await client.stop()
  }
})

test('RPC launches a Windows batch shim from a path with spaces', {
  skip: process.platform !== 'win32'
}, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi rpc shim-'))
  const target = path.join(directory, 'pi.cmd')
  const responder = `let buffer='';process.stdin.on('data',chunk=>{buffer+=chunk;const newline=buffer.indexOf('\\n');if(newline<0)return;const request=JSON.parse(buffer.slice(0,newline));process.stdout.write(JSON.stringify({type:'response',id:request.id,success:true,data:'shim-ok'})+'\\n')})`
  const encoded = Buffer.from(responder).toString('base64')
  writeFileSync(
    target,
    `@echo off\r\n"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"\r\n`
  )
  const client = new PiRpcClient({ command: target, args: [], cwd: process.cwd() })
  try {
    client.start()
    assert.equal(await client.request({ type: 'get_state' }), 'shim-ok')
  } finally {
    await client.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('RPC joins a fragmented record once after buffering its chunks', () => {
  const client = new PiRpcClient({ command: process.execPath, args: [], cwd: process.cwd() })
  const message = 'x'.repeat(256 * 1024)
  const line = Buffer.from(`${JSON.stringify({ type: 'test', message })}\n`)
  const originalConcat = Buffer.concat
  let concatCalls = 0
  let received: unknown
  const consume = (client as any).consume.bind(client) as (chunk: Buffer) => void
  client.on('event', (event) => { received = event })
  Buffer.concat = function (...args: Parameters<typeof Buffer.concat>): Buffer {
    concatCalls += 1
    return originalConcat.apply(Buffer, args)
  }
  try {
    for (let offset = 0; offset < line.length - 1; offset += 1024) {
      consume(line.subarray(offset, Math.min(offset + 1024, line.length - 1)))
    }
    assert.ok((client as any).bufferedChunks.length <= 4)
    consume(line.subarray(line.length - 1))
  } finally {
    Buffer.concat = originalConcat
  }
  assert.equal(concatCalls, 1)
  assert.deepEqual(received, { type: 'test', message })
})

test('RPC drops an oversized record without retaining the rest of its bytes', () => {
  const client = new PiRpcClient({ command: process.execPath, args: [], cwd: process.cwd() })
  const consume = (client as any).consume.bind(client) as (chunk: Buffer) => void
  const errors: string[] = []
  let received: unknown
  client.on('protocol-error', ({ line }: { line: string }) => errors.push(line))
  client.on('event', (event) => { received = event })

  consume(Buffer.alloc(MAX_RPC_RECORD_BYTES + 1))
  assert.equal((client as any).bufferedBytes, 0)
  assert.equal((client as any).discardingOversizedRecord, true)

  consume(Buffer.from(`\n${JSON.stringify({ type: 'after_oversized_record' })}\n`))
  assert.equal(errors.length, 1)
  assert.deepEqual(received, { type: 'after_oversized_record' })
  assert.equal((client as any).discardingOversizedRecord, false)
})

test('stderr is assembled across chunks and an unterminated final line is flushed', async () => {
  // Two writes with a pause between them arrive as separate pipe chunks. The
  // first ends mid-line, so splitting per chunk used to report "Error: " and
  // "boom" as two diagnostics; the last line never ends a line at all.
  const script = String.raw`
    process.stdin.once('data', () => {
      process.stderr.write('Error: ', () => {
        setTimeout(() => {
          process.stderr.write('boom\nlast line without newline', () => process.exit(0))
        }, 25)
      })
    });`
  const client = clientFor(script)
  const lines: string[] = []
  client.on('stderr', (line: string) => lines.push(line))
  try {
    const exited = once(client, 'exit', { signal: AbortSignal.timeout(10_000) })
    client.notify({ type: 'go' })
    await exited
    assert.deepEqual(client.stderrTail, ['Error: boom', 'last line without newline'])
    assert.deepEqual(lines, ['Error: boom', 'last line without newline'])
  } finally {
    await client.stop()
  }
})

test('an unterminated stderr line is bounded by the same tail budget', () => {
  const client = new PiRpcClient({ command: process.execPath, args: [], cwd: process.cwd() })
  const append = (client as unknown as { appendStderr: (text: string) => void }).appendStderr.bind(client)
  const partialOf = (): string => (client as unknown as { stderrPartial: string }).stderrPartial
  // A writer that never emits a newline (a one-line JSON or base64 dump) used
  // to grow the carried partial without bound: every chunk copied the whole
  // accumulated string, and the memory bound the retained lines obey was not
  // applied at all.
  append('x'.repeat(MAX_RPC_STDERR_TAIL_BYTES))
  append('y'.repeat(64 * 1024))
  assert.ok(Buffer.byteLength(partialOf(), 'utf8') <= MAX_RPC_STDERR_TAIL_BYTES)
  assert.ok(partialOf().endsWith('y'), 'the newest bytes are what a diagnostic tail keeps')
  // The cut is byte-safe: a multi-byte character split by the bound must not
  // decode into a replacement character.
  append('中'.repeat(200_000))
  assert.ok(Buffer.byteLength(partialOf(), 'utf8') <= MAX_RPC_STDERR_TAIL_BYTES)
  assert.equal(partialOf().startsWith('�'), false)
})

test('RPC bounds retained stderr by bytes and keeps the newest diagnostic tail', async () => {
  const noisy = String.raw`
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  const newline = buffer.indexOf('\n');
  if (newline === -1) return;
  const command = JSON.parse(buffer.slice(0, newline));
  process.stderr.write('x'.repeat(1024 * 1024) + 'TAIL', () => {
    process.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true }) + '\n');
  });
});`
  const client = clientFor(noisy)
  try {
    await client.request({ type: 'noisy' })
    await client.stop()
    const tail = client.stderrTail
    const bytes = tail.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0)
    assert.ok(bytes <= MAX_RPC_STDERR_TAIL_BYTES)
    assert.ok(tail.length <= 200)
    assert.ok(tail.join('').endsWith('TAIL'))
  } finally {
    await client.stop()
  }
})

test('a failed spawn cannot report a running transport', async () => {
  const client = new PiRpcClient({ command: path.join(process.cwd(), 'missing-pi-executable'), args: [], cwd: process.cwd() })
  const failed = new Promise<void>((resolve) => { client.once('error', () => resolve()) })
  client.start()
  const request = assert.rejects(client.request({ type: 'get_state' }), /Failed to start|not running|exited/)
  await failed
  assert.equal(client.running, false)
  await request
  await client.stop()
})

test('stopping rejects commands with no deadline and closes the transport', async () => {
  const client = clientFor()
  await client.request({ type: 'echo', value: 'ready' })
  const waiting = assert.rejects(client.request({ type: 'wait' }, 0), /stop|exit/i)
  await client.stop()
  await waiting
  assert.equal(client.running, false)
  await assert.rejects(client.request({ type: 'echo' }), /not running/)
})

test('Pi exit drains final records and rejects pending requests when a descendant holds the pipes', async () => {
  const fixture = String.raw`
    const { spawn } = require('node:child_process');
    const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true
    });
    descendant.unref();
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const request = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (request.type === 'wait') continue;
        const response = { type: 'response', id: request.id, success: true, data: descendant.pid };
        if (request.type === 'quit') {
          const events = Array.from({ length: 250 }, (_, index) => ({ type: 'fixture', index, text: 'x'.repeat(1024) }));
          const final = [...events, response].map(record => JSON.stringify(record) + '\n').join('');
          process.stdout.write(final, () => process.exit(7));
        } else {
          process.stdout.write(JSON.stringify(response) + '\n');
        }
      }
    });`
  const client = clientFor(fixture)
  let descendantPid: number | undefined
  try {
    descendantPid = await client.request<number>({ type: 'get_state' }, 3000)
    assert.ok(descendantPid)
    const exit = once(client, 'exit', { signal: AbortSignal.timeout(5000) })
    const waiting = assert.rejects(client.request({ type: 'wait' }, 0), /pi exited \(code 7/)
    let finalIndex = -1
    client.on('event', (event) => { finalIndex = event.index })
    const [descendant, [{ code }]] = await Promise.all([client.request({ type: 'quit' }), exit, waiting])
    assert.equal(descendant, descendantPid)
    assert.equal(finalIndex, 249)
    assert.equal(code, 7)
    assert.equal(client.running, false)
  } finally {
    if (descendantPid) {
      try { process.kill(descendantPid, 'SIGKILL') } catch { /* fixture process already exited */ }
    }
    await client.stop()
  }
})

test('a request that cannot be serialized releases its pending slot', async () => {
  const client = clientFor()
  try {
    await assert.rejects(client.request({ type: 'echo', value: 1n }, 0))
    assert.equal((client as any).pending.size, 0)
    assert.equal(await client.request({ type: 'echo', value: 'still works' }), 'still works')
  } finally {
    await client.stop()
  }
})

test('RPC rejects an outbound record before escaped JSON exceeds the write limit', async () => {
  const client = clientFor()
  const oversized = '\u0000'.repeat(Math.floor(MAX_RPC_QUEUED_WRITE_BYTES / 6) + 1)
  try {
    await assert.rejects(
      client.request({ type: 'echo', value: oversized }, 0),
      /Pi RPC record exceeds the 64 MB limit/
    )
    assert.equal((client as any).pending.size, 0)
    assert.equal((client as any).writeQueue.length, 0)
    assert.equal(await client.request({ type: 'echo', value: 'still works' }), 'still works')
  } finally {
    await client.stop()
  }
})

test('stop lets Pi finish its EOF cleanup before forcing termination', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-stop-'))
  const marker = path.join(dir, 'disposed')
  const client = clientFor(echo + `
    process.stdin.on('end', () => setTimeout(() => {
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'disposed');
    }, 80));`)
  try {
    await client.request({ type: 'echo', value: 'ready' })
    await client.stop()
    assert.equal(existsSync(marker), true, 'the process must finish disposing its session and tools')
  } finally {
    await client.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stopping Pi also terminates its child processes', async () => {
  const grandchild = 'setInterval(() => {}, 1000)'
  const parent = String.raw`
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const command = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        process.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: String(child.pid) }) + '\n');
      }
    });
    setInterval(() => {}, 1000);
  `
  const client = clientFor(parent)
  let childPid = 0
  try {
    childPid = Number(await client.request({ type: 'ready' }))
    assert.ok(Number.isInteger(childPid) && childPid > 0)
    await client.stop()
    let childStillRunning = true
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        process.kill(childPid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          childStillRunning = false
          break
        }
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(childStillRunning, false, 'the grandchild must exit before stop resolves')
  } finally {
    await client.stop()
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* the tree was already terminated */ }
    }
  }
})

test('explicit RPC command errors reject with PiRpcCommandError while timeouts do not', async () => {
  const responder = String.raw`
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const command = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (command.type === 'fail_me') {
      process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: 'prompt', success: false, error: 'Model not selected' }) + '\n');
    }
  }
});`
  const client = clientFor(responder)
  try {
    await assert.rejects(
      () => client.request({ type: 'fail_me' }),
      (error: unknown) =>
        error instanceof PiRpcCommandError &&
        isRpcCommandError(error) &&
        error.command === 'prompt' &&
        /Model not selected/.test(error.message)
    )
    await assert.rejects(
      () => client.request({ type: 'hang_me' }, 50),
      (error: unknown) => error instanceof Error && !isRpcCommandError(error) && !isPreSendRpcError(error)
    )
  } finally {
    await client.stop()
  }
})
