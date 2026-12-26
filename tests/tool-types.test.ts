import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { browserUseExtension } from '../src/main/pi/browser-use'
import { computerUseExtension } from '../src/main/pi/computer-use'
import { imageToolExtension } from '../src/main/pi/image-tool'
import { sideChatExtension } from '../src/main/pi/side-chat'
import { subagentExtension } from '../src/main/pi/subagent'
import { swarmExtension } from '../src/main/pi/swarm'
import { taskModesExtension } from '../src/main/pi/task-modes'
import { TOOL_TYPES } from '../src/main/pi/tool-types'

// A data URL has no node_modules lookup. Exercise the actual registration
// code and compare every tool to the same extension with the full library.
async function schemas(source: string) {
  const tools = new Map<string, unknown>()
  const extension = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  extension.default({
    on() {},
    registerCommand() {},
    registerTool(tool: { name: string; parameters: unknown }) {
      tools.set(tool.name, tool.parameters)
    }
  })
  return tools
}

test('desktop extensions load offline with the same tool schemas as TypeBox', async () => {
  const entry = createRequire(resolve('package.json')).resolve('typebox')
  const reference = `import { Type } from '${pathToFileURL(entry).href}';`
  for (const source of [
    taskModesExtension(), browserUseExtension(), computerUseExtension(), imageToolExtension(),
    subagentExtension(), swarmExtension(),
    sideChatExtension({ bridgeUrl: '', bridgeToken: '', extensionPath: 'side.mjs' })
  ]) {
    assert.ok(source.includes(TOOL_TYPES))
    const actual = await schemas(source)
    assert.ok(actual.size > 0)
    assert.deepEqual(actual, await schemas(source.replace(TOOL_TYPES, () => reference)))
  }
})
