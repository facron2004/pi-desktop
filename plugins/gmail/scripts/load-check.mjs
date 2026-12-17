/**
 * Loads the extension through jiti — the loader Pi itself uses for a package's
 * TypeScript entry — with a fake ExtensionAPI, then checks the registration
 * surface and the system-prompt hook.
 *
 *   node scripts/load-check.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createJiti } from 'jiti'

const here = path.dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(import.meta.url, { interopDefault: true })

const tools = new Map()
const commands = new Map()
const hooks = new Map()

const pi = {
  registerTool(tool) {
    tools.set(tool.name, tool)
  },
  registerCommand(name, command) {
    commands.set(name, command)
  },
  on(event, handler) {
    hooks.set(event, handler)
  },
}

const loaded = await jiti.import(path.join(here, '..', 'extensions', 'gmail.ts'))
const factory = typeof loaded === 'function' ? loaded : loaded.default
assert.equal(typeof factory, 'function', 'extension default export is a function')
factory(pi)

assert.equal(tools.size, 9)
assert.ok(commands.has('gmail'))
assert.ok(hooks.has('before_agent_start'))

const guidance = await hooks.get('before_agent_start')({ systemPrompt: 'base prompt', messageType: 'user', prompt: 'hello' })
assert.ok(guidance?.systemPrompt?.includes('PI GMAIL TOOLS'))
assert.ok(guidance.systemPrompt.startsWith('base prompt'))

const again = await hooks.get('before_agent_start')({ systemPrompt: guidance.systemPrompt, messageType: 'user', prompt: 'hi' })
assert.equal(again, undefined, 'prompt guidance is appended once')

process.stdout.write(`jiti load ok: ${tools.size} tools, command ${[...commands.keys()].join(', ')}\n`)
