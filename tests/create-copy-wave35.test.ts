import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 35: the create menu says where the scaffold lands.
 *
 * It used to promise "Create a plugin or skill in this project", while
 * createResource writes under the Pi agent directory (agentDir/extensions or
 * agentDir/skills) - a user-level file, not a project one. The copy now matches
 * the destination the code proves.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test("the create menu names the agent folder the scaffold lands in", () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  assert.match(marketplace, /description: "Create a plugin or skill in this app's agent folder\."/)
  assert.doesNotMatch(marketplace, /Create a plugin or skill in this project/)

  const main = read('src/main/marketplace.ts')
  assert.match(
    main,
    /const resourceRoot = path\.join\(agentDir, kind === 'skill' \? 'skills' : 'extensions'\)/
  )

  assert.equal(
    translate("Create a plugin or skill in this app's agent folder.", 'zh-CN'),
    '在应用的 agent 目录中创建插件或技能。'
  )
})
