/** Run through first-chat-startup.mjs --model to share its isolated Pi and IPC fixture. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export async function measureModelRequest({
  agentDir, workspace, createSupervisor, wireEnsure, median, roundMs, rounds, setWarmup
}) {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ at: performance.now(), payload: JSON.parse(body) })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta, finish_reason) => JSON.stringify({
      id: 'bench', object: 'chat.completion.chunk', created: 1, model: 'bench',
      choices: [{ index: 0, delta, finish_reason }]
    })
    res.write('data: ' + chunk({ role: 'assistant', content: 'fixture reply' }, null) + '\n\n')
    res.end('data: ' + chunk({}, 'stop') + '\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const models = path.join(agentDir, 'models.json')
  const registry = JSON.parse(readFileSync(models, 'utf8'))
  registry.providers.fixture.baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  writeFileSync(models, JSON.stringify(registry))

  async function run(warm, index) {
    setWarmup(warm)
    const supervisor = createSupervisor()
    const ensure = wireEnsure(supervisor)
    const sessionKey = 'draft:model-' + index + '-' + warm
    const start = performance.now()
    const count = requests.length
    try {
      const ready = await ensure({}, { sessionKey, cwd: workspace, model: 'fixture/bench', thinkingLevel: 'off', prewarm: true })
      assert.deepEqual(ready, { ok: true })
      const boot = performance.now() - start
      const state = await supervisor.request(sessionKey, 'get_state')
      assert.equal(state.model?.provider, 'fixture')
      assert.equal(state.model.id, 'bench')
      await sleep(350)
      assert.equal(requests.length, count, 'warmup issued a model request')
      async function send(turn) {
        let first
        const settled = Promise.withResolvers()
        const listener = ({ event }) => {
          if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta' &&
              event.assistantMessageEvent.delta === 'fixture reply') first ??= performance.now()
          if (event.type === 'agent_settled') settled.resolve()
        }
        supervisor.on('event', listener)
        const message = 'Local latency check ' + index + '-' + turn
        const sent = performance.now()
        await supervisor.request(sessionKey, 'prompt', { message })
        const timer = setTimeout(() => settled.reject(new Error('Pi never settled')), 15000)
        try { await settled.promise } finally {
          clearTimeout(timer)
          supervisor.off('event', listener)
        }
        assert.equal(requests.length, count + turn + 1)
        const { at, payload } = requests[count + turn]
        assert.equal(payload.model, 'bench')
        assert.ok(JSON.stringify(payload.messages.at(-1).content).includes(message))
        assert.ok(first >= at, 'missing text delta')
        return { request: at - sent, firstText: first - sent, payload }
      }
      const initial = await send(0)
      const followup = await send(1)
      assert.ok(followup.payload.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes('fixture reply')))
      return { boot, ...initial, nextRequest: followup.request, nextText: followup.firstText }
    } finally {
      await supervisor.stop()
    }
  }

  try {
    const samples = { lazy: [], warm: [] }
    for (let i = 0; i < rounds; i++) {
      for (const warm of i % 2 ? [true, false] : [false, true]) {
        samples[warm ? 'warm' : 'lazy'].push(await run(warm, i))
      }
      const a = samples.lazy[i].payload
      const b = samples.warm[i].payload
      assert.deepEqual(b.tools, a.tools)
      assert.deepEqual(b.messages.at(-1), a.messages.at(-1))
    }
    const summarize = rows => Object.fromEntries(['boot', 'request', 'firstText', 'nextRequest', 'nextText'].map(key =>
      [key + 'Ms', roundMs(median(rows.map(row => row[key])))])
    )
    console.log(JSON.stringify({ rounds, requests: requests.length, lazy: summarize(samples.lazy), warm: summarize(samples.warm) }))
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
