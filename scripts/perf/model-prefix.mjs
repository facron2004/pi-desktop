/** Run through first-chat-startup.mjs --prefix. Only the isolated loopback provider sees the requests. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export async function measurePrefix({ agentDir, workspace, createSupervisor, wireEnsure, setPackageDir }) {
  const requests = []
  // Only this isolated catalog uses a 12-second TTL. Pi keeps a ten-second
  // margin, so a slow in-flight response should be refreshed after two seconds.
  const probeWarm = process.argv.includes('--warm')
  const warmed = Promise.withResolvers()
  const refreshes = []
  const model = 'marvis/deepseek-v4.1-flash-external'
  const kimiModel = 'trae-cn/kimi-k3.2-flash-max'
  const files = Array.from({ length: 4 }, (_, i) => 'sector-' + i + '.txt')
  const codes = ['JUNIPER', 'SUNSET', 'PLUM', 'PINE']
  for (const [i, file] of files.entries()) {
    const lines = Array.from({ length: 610 }, (_, j) =>
      'Batch ' + j + ' contains ' + ((i * 173 + j * 137 + 11) % 1000) + ' samples processed in sector ' + i + '.')
    lines[222] = 'Verification word for sector ' + i + ' is ' + codes[i] + '.'
    writeFileSync(path.join(workspace, file), lines.join('\n'))
  }
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body)
    const n = requests.length
    const refresh = probeWarm && (payload.max_tokens === 1 || payload.max_completion_tokens === 1)
    if (refresh) refreshes.push(payload)
    else requests.push(payload)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id: 'bench' + n, object: 'chat.completion.chunk', created: 1, model: payload.model || model,
      choices: [{ index: 0, delta, finish_reason }]
    }) + '\n\n')
    if (refresh) {
      send({ role: 'assistant', content: 'x' }, 'length')
      res.end('data: [DONE]\n\n')
      warmed.resolve()
      return
    }
    send({ role: 'assistant', reasoning_content: 'Synthetic reasoning for request ' + n }, null)
    if (probeWarm && n === 1) await Promise.race([warmed.promise, sleep(5000, null, { ref: false })])
    if (n === 0 || n === 4 || n === 6) {
      const reads = n === 0 ? files : files.slice(0, 1)
      send({ role: 'assistant', tool_calls: reads.map((file, index) => ({
        index, type: 'function', id: 'call' + n + '-' + index,
        function: { name: 'read', arguments: JSON.stringify({ path: file }) }
      })) }, null)
      send({}, 'tool_calls')
    } else if (n === 8) {
      send({ role: 'assistant', tool_calls: [{
        index: 0, type: 'function', id: 'finish',
        function: { name: 'desktop_goal_finish', arguments: JSON.stringify({ status: 'complete', summary: codes[0] }) }
      }] }, null)
      send({}, 'tool_calls')
    } else {
      send({ role: 'assistant', content: codes[n - 1] ?? 'end' }, null)
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const models = path.join(agentDir, 'models.json')
  const registry = JSON.parse(readFileSync(models, 'utf8'))
  const fixture = registry.providers.fixture
  registry.providers.magpie = {
    ...fixture, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    models: [
      { ...fixture.models[0], id: model, contextWindow: 1000000, reasoning: true,
        ...(probeWarm ? { promptCache: { short: 12 } } : {}) },
      { ...fixture.models[0], id: kimiModel, contextWindow: 240000, reasoning: true }
    ],
    compat: { sendSessionAffinityHeaders: true }
  }
  writeFileSync(models, JSON.stringify(registry))
  let supervisor = createSupervisor(true)
  let sessionKey = 'draft:prefix'
  const resume = process.argv.includes('--resume')
  try {
    const ready = await wireEnsure(supervisor)({}, {
      sessionKey, cwd: workspace, model: 'magpie/' + model, thinkingLevel: 'max', prewarm: true
    })
    assert.deepEqual(ready, { ok: true })
    async function prompt(message) {
      const settled = Promise.withResolvers()
      const listener = ({ event }) => {
        if (event.type === 'agent_settled') settled.resolve()
      }
      supervisor.on('event', listener)
      const timer = setTimeout(() => settled.reject(new Error('Pi never settled')), 15000)
      try {
        await supervisor.request(sessionKey, 'prompt', { message })
        await settled.promise
      } finally {
        clearTimeout(timer)
        supervisor.off('event', listener)
      }
    }
    for (let turn = 0; turn < 3; turn++) {
      await prompt((turn === 0 ? 'Read the four sector files. ' : '') +
        'Reply with only the verification word for sector ' + turn + '.')
      assert.equal(requests.length, turn + 2)
      if (probeWarm && turn === 0) {
        assert.equal(refreshes.length, 1, 'missing active refresh')
        await sleep(2300)
        assert.equal(refreshes.length, 1, 'idle conversation triggered a second refresh')
        assert.deepEqual(refreshes[0].messages, requests[1].messages)
        assert.deepEqual(refreshes[0].tools, requests[1].tools)
      }
      if (resume && turn < 2) {
        const state = await supervisor.request(sessionKey, 'get_state', {})
        assert.ok(state.sessionFile)
        await supervisor.stop()
        // Reopen from a different installation and then return to the first.
        // Only the fixture child sees this package root.
        setPackageDir(turn === 0 ? path.join(workspace, 'relocated-pi') : undefined)
        supervisor = createSupervisor(true)
        sessionKey = state.sessionFile
        assert.deepEqual(await wireEnsure(supervisor)({}, {
          sessionKey, sessionFile: state.sessionFile, cwd: workspace, model: 'magpie/' + model,
          thinkingLevel: 'max'
        }), { ok: true })
      }
    }
    for (const request of requests.slice(1)) {
      assert.equal(request.model, model)
      assert.deepEqual(request.messages.filter(m => m.reasoning_content).map(m => m.reasoning_content),
        ['Synthetic reasoning for request 0'])
      const results = request.messages.filter(m => m.role === 'tool')
      assert.equal(results.length, files.length)
      for (const [i, result] of results.entries()) assert.ok(JSON.stringify(result.content).includes(codes[i]))
      const notices = request.messages.filter(m => JSON.stringify(m.content).includes('Browser Use is enabled'))
      assert.equal(notices.length, 1)
      assert.ok(JSON.stringify(notices[0].content).includes('Computer Use is enabled'))
    }
    const retained = requests.slice(2).map((request, i) => {
      const prior = requests[i + 1]
      assert.deepEqual(request.tools, prior.tools)
      assert.equal(request.messages[prior.messages.length].content, codes[i])
      if (resume) {
        const updates = request.messages.slice(1).filter(m => m.role === 'system')
        assert.equal(updates.length, i + 1)
        assert.match(updates[0].content, /relocated-pi/)
        if (i === 1) {
          assert.doesNotMatch(updates[1].content, /relocated-pi/)
          const initialDocs = requests[0].messages[0].content.match(/<docs>[\s\S]*?<\/docs>/)?.[0]
          assert.ok(initialDocs && updates[1].content.endsWith(initialDocs))
        }
      }
      const same = prior.messages.every((m, j) => JSON.stringify(m) === JSON.stringify(request.messages[j]))
      assert.ok(same, 'a follow-up changed the prior request prefix')
      return Buffer.byteLength(JSON.stringify(prior.messages))
    })
    assert.ok(retained.every(bytes => bytes > 100000), 'a follow-up lost the long request prefix')
    const history = await supervisor.request(sessionKey, 'get_messages', {})
    const thoughts = history.messages.filter(m => m.role === 'assistant')
      .flatMap(m => m.content.filter(p => p.type === 'thinking').map(p => p.thinking))
    assert.deepEqual(thoughts, [0, 1, 2, 3].map(n => 'Synthetic reasoning for request ' + n))
    const goal = 'Read sector-0.txt and verify its code.\n' + 'Details of the test case.\n'.repeat(500) + 'End of goal.'
    await prompt('/goal --once ' + goal)
    // Two ordinary text stops after successful reads force Pi to emit
    // agent_before_settle twice before the finish tool closes the goal.
    assert.equal(requests.length, 9)
    for (const request of requests.slice(4)) {
      const bodies = request.messages.map(m => JSON.stringify(m.content))
      assert.equal(bodies.join('').split('End of goal.').length - 1, 1)
      const index = bodies.findIndex(body => body.includes('End of goal.'))
      assert.ok(bodies[index].includes(JSON.stringify(goal)))
      assert.ok(bodies[index - 1]?.includes('desktop_goal_finish'))
    }
    for (let i = 5; i < requests.length; i++) {
      const previous = requests[i - 1]
      assert.deepEqual(requests[i].tools, previous.tools)
      assert.ok(previous.messages.every((m, j) => JSON.stringify(m) === JSON.stringify(requests[i].messages[j])),
        'goal continuation lost the prefix at request ' + i)
    }
    // The second successful read returned exactly the same bytes. The prompt
    // keeps its prefix and steers the next round toward a different check.
    const reminders = requests[8].messages.map(m => JSON.stringify(m.content))
    assert.equal(reminders.filter(text => text.includes('Continue toward the active goal.')).length, 1)
    assert.equal(reminders.filter(text => text.includes('gave no new evidence')).length, 1)
    assert.equal(requests[5].messages.filter(m => m.role === 'tool').length, files.length + 1)
    assert.equal(requests[5].messages.at(-1).role, 'tool')
    assert.equal(requests[5].messages.at(-2).reasoning_content, 'Synthetic reasoning for request 4')

    // Verify a second OpenAI Completions reasoning model (Kimi K3.2 Flash) gets
    // the exact same prefix retention, single capability notice, and finished-
    // reasoning omission across follow-ups.
    const kimiKey = 'draft:prefix-kimi'
    const kimiReady = await wireEnsure(supervisor)({}, {
      sessionKey: kimiKey, cwd: workspace, model: 'magpie/' + kimiModel, thinkingLevel: 'max', prewarm: true
    })
    assert.deepEqual(kimiReady, { ok: true })
    async function promptKey(key, message) {
      const settled = Promise.withResolvers()
      const listener = ({ event }) => {
        if (event.type === 'agent_settled') settled.resolve()
      }
      supervisor.on('event', listener)
      const timer = setTimeout(() => settled.reject(new Error('Pi never settled')), 15000)
      try {
        await supervisor.request(key, 'prompt', { message })
        await settled.promise
      } finally {
        clearTimeout(timer)
        supervisor.off('event', listener)
      }
    }
    const kimiStart = requests.length
    await promptKey(kimiKey, 'First Kimi question.')
    await promptKey(kimiKey, 'Second Kimi follow-up.')
    assert.equal(requests.length, kimiStart + 2)
    const kimiFirst = requests[kimiStart]
    const kimiSecond = requests[kimiStart + 1]
    assert.equal(kimiSecond.model, kimiModel)
    assert.deepEqual(kimiSecond.tools, kimiFirst.tools)
    assert.ok(kimiFirst.messages.every((m, j) => JSON.stringify(m) === JSON.stringify(kimiSecond.messages[j])),
      'Kimi follow-up changed the prior request prefix')
    assert.deepEqual(kimiSecond.messages.filter(m => m.reasoning_content), [],
      'Kimi follow-up replayed finished plain reasoning_content')
    assert.equal(
      kimiSecond.messages.filter(m => JSON.stringify(m.content).includes('Browser Use is enabled')).length,
      1
    )
    const kimiHistory = await supervisor.request(kimiKey, 'get_messages', {})
    const persistedCapNotices = kimiHistory.messages.filter(m => m.customType === 'desktop-computer-context')
    assert.equal(persistedCapNotices.length, 1, 'identical capability notice should not be duplicated in session history')
    console.log(JSON.stringify({ requests: requests.length, retained, goalCopiesPerRequest: 1, kimiPrefixRetained: true,
      refreshes: refreshes.length }))
  } finally {
    setPackageDir(undefined)
    await supervisor.stop()
    server.closeAllConnections()
    server.close()
  }
}
