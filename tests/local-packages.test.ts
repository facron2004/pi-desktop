import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { marketplaceEntryKeys } from '@shared/marketplace'
import type { ManagedPackage } from '@shared/marketplace'
import { findLocalPackage, listLocalPackages, openLocalPackageFolder } from '../src/main/local-packages'
import { openMarketplaceFolder } from '../src/main/marketplace-folders'

function fixture(): { root: string; plugins: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-local-packages-'))
  const plugins = path.join(root, 'plugins')
  mkdirSync(plugins, { recursive: true })
  return { root, plugins, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function packageAt(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest), 'utf8')
}

test('a local plugin is read from its manifest, with its npm specifier as the install source', async () => {
  const { plugins, cleanup } = fixture()
  try {
    const dir = path.join(plugins, 'mermaid')
    packageAt(dir, {
      name: 'pi-mermaid-plugin',
      version: '0.1.0',
      description: 'Mermaid diagram authoring for Pi.',
      license: 'MIT',
      keywords: ['pi-package', 'mermaid'],
      author: { name: 'Facron' },
      pi: { extensions: ['./extensions/mermaid.ts'], skills: ['./skills'] }
    })
    const packages = await listLocalPackages(plugins)
    assert.equal(packages.length, 1)
    const [pkg] = packages
    assert.equal(pkg?.id, 'local:pi-mermaid-plugin')
    assert.equal(pkg?.entry.kind, 'plugin')
    assert.equal(pkg?.entry.source, 'local')
    assert.equal(pkg?.entry.name, 'pi-mermaid-plugin')
    assert.equal(pkg?.entry.version, '0.1.0')
    assert.equal(pkg?.entry.license, 'MIT')
    assert.equal(pkg?.entry.author, 'Facron')
    assert.equal(pkg?.entry.category, '')
    // The published package is the install source; the folder this build ships
    // stays the offline fallback in `installMarketplaceEntry`.
    assert.equal(pkg?.entry.install, 'npm:pi-mermaid-plugin')
    assert.equal(pkg?.entry.npmPackage, 'pi-mermaid-plugin')
    assert.equal(pkg?.entry.localPath, path.resolve(dir))
    assert.ok(pkg && marketplaceEntryKeys(pkg.entry).includes('npm:pi-mermaid-plugin'))
  } finally {
    cleanup()
  }
})

test('the package can name its display name and its own mark', async () => {
  const { plugins, cleanup } = fixture()
  try {
    const dir = path.join(plugins, 'suite')
    packageAt(dir, {
      name: 'pi-pm-suite',
      displayName: 'Product Manager Suite',
      pi: { icon: './icon.svg', extensions: ['./extensions/suite.ts'] }
    })
    writeFileSync(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    const packages = await listLocalPackages(plugins)
    assert.equal(packages[0]?.entry.name, 'Product Manager Suite')
    assert.match(packages[0]?.entry.icon ?? '', /^data:image\/svg\+xml;base64,/)
  } finally {
    cleanup()
  }
})

test('a package declares the status chips its details sheet shows', async () => {
  const { plugins, cleanup } = fixture()
  try {
    const dir = path.join(plugins, 'gmail')
    packageAt(dir, {
      name: 'pi-gmail-plugin',
      pi: {
        skills: ['./skills'],
        tags: [
          'gmcli',
          'Google OAuth',
          '   ',
          'this tag is far too long to be a chip',
          'multi-account',
          'oauth',
          'mail',
          'search',
          'drafts'
        ]
      }
    })
    mkdirSync(path.join(dir, 'skills', 'gmail'), { recursive: true })
    writeFileSync(path.join(dir, 'skills', 'gmail', 'SKILL.md'), '---\nname: gmail\n---\n', 'utf8')
    const [pkg] = await listLocalPackages(plugins)
    // Blank and oversized entries are dropped, and only the first six chips
    // survive: a row of tags is a glance, not a second description.
    assert.deepEqual(pkg?.entry.tags, [
      'gmcli',
      'Google OAuth',
      'multi-account',
      'oauth',
      'mail',
      'search'
    ])
  } finally {
    cleanup()
  }
})

test('a package names its shop category, what it declares and its README', async () => {
  const { plugins, cleanup } = fixture()
  try {
    const dir = path.join(plugins, 'finance')
    packageAt(dir, {
      name: 'pi-hithink-ifind',
      description: 'A-share data.',
      pi: {
        category: 'finance',
        extensions: ['./extensions/one.ts', './extensions/two.ts'],
        skills: ['./skills']
      }
    })
    for (const name of ['market', 'valuation']) {
      mkdirSync(path.join(dir, 'skills', name), { recursive: true })
      writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), `# ${name}\n`, 'utf8')
    }
    writeFileSync(path.join(dir, 'README.md'), '# iFinD\n\nA-share data.\n', 'utf8')
    const [pkg] = await listLocalPackages(plugins)
    assert.equal(pkg?.entry.category, 'finance')
    assert.deepEqual(pkg?.entry.declares?.extensions, ['./extensions/one.ts', './extensions/two.ts'])
    // A skills folder is expanded to the names it holds, not kept as `./skills`.
    assert.deepEqual((pkg?.entry.declares?.skills ?? []).slice().sort(), ['market', 'valuation'])
    assert.match(pkg?.entry.readme ?? '', /^# iFinD/)
  } finally {
    cleanup()
  }
})

test('an invalid category leaves the card without a chip', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'odd'), {
      name: 'pi-odd',
      pi: { category: '../escape', skills: ['./skills'] }
    })
    assert.equal((await listLocalPackages(plugins))[0]?.entry.category, '')
  } finally {
    cleanup()
  }
})

test('a package can declare how its install is finished', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'ifind'), {
      name: 'pi-hithink-ifind',
      pi: {
        category: 'finance',
        skills: ['./skills'],
        setup: {
          kind: 'api-key',
          command: 'hithink-finance',
          statusArgs: ['auth', 'status'],
          loginArgs: ['auth', 'login', '--api-key-stdin', '--replace'],
          keyLabel: 'iFinD API Key',
          hintUrl: 'https://example.com/key'
        }
      }
    })
    packageAt(path.join(plugins, 'xhs'), {
      name: 'pi-xiaohongshu',
      pi: {
        skills: ['./skills'],
        setup: {
          kind: 'mcp',
          server: {
            name: 'xiaohongshu',
            command: 'npx',
            args: ['-y', '@the-thing/xiaohongshu-mcp@latest'],
            description: 'Xiaohongshu search and publish.'
          },
          note: 'Scan the QR code on first use.'
        }
      }
    })
    const packages = await listLocalPackages(plugins)
    const ifind = packages.find((pkg) => pkg.entry.name === 'pi-hithink-ifind')
    assert.equal(ifind?.entry.setup?.kind, 'api-key')
    assert.equal(ifind?.entry.setup?.command, 'hithink-finance')
    assert.deepEqual(ifind?.entry.setup?.loginArgs, ['auth', 'login', '--api-key-stdin', '--replace'])
    assert.equal(ifind?.entry.setup?.keyLabel, 'iFinD API Key')
    const xhs = packages.find((pkg) => pkg.entry.name === 'pi-xiaohongshu')
    assert.equal(xhs?.entry.setup?.kind, 'mcp')
    assert.equal(xhs?.entry.setup?.server.name, 'xiaohongshu')
    assert.deepEqual(xhs?.entry.setup?.server.args, ['-y', '@the-thing/xiaohongshu-mcp@latest'])
  } finally {
    cleanup()
  }
})

test('a setup command is not accepted with a line break or a missing executable', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'broken'), {
      name: 'pi-broken',
      pi: {
        skills: ['./skills'],
        setup: { kind: 'api-key', command: 'bad\ncommand' }
      }
    })
    packageAt(path.join(plugins, 'no-command'), {
      name: 'pi-no-command',
      pi: { skills: ['./skills'], setup: { kind: 'mcp', server: { name: 'x', args: [] } } }
    })
    const packages = await listLocalPackages(plugins)
    assert.equal(packages.find((pkg) => pkg.entry.name === 'pi-broken')?.entry.setup, undefined)
    assert.equal(packages.find((pkg) => pkg.entry.name === 'pi-no-command')?.entry.setup, undefined)
  } finally {
    cleanup()
  }
})

test('an icon outside the package folder is not read', async () => {
  const { root, plugins, cleanup } = fixture()
  try {
    writeFileSync(path.join(root, 'outside.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    packageAt(path.join(plugins, 'suite'), {
      name: 'pi-suite',
      pi: { icon: '../outside.svg', extensions: ['./extensions/suite.ts'] }
    })
    assert.equal((await listLocalPackages(plugins))[0]?.entry.icon, undefined)
  } finally {
    cleanup()
  }
})

test('a skills-only package is a skill, and a package without a pi manifest is skipped', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'skills-only'), {
      name: 'pi-skills-only',
      pi: { skills: ['./skills'] }
    })
    packageAt(path.join(plugins, 'not-a-pi-package'), { name: 'left-pad' })
    packageAt(path.join(plugins, 'no-name'), { pi: { skills: ['./skills'] } })
    const packages = await listLocalPackages(plugins)
    assert.deepEqual(
      packages.map((pkg) => [pkg.entry.name, pkg.entry.kind]),
      [['pi-skills-only', 'skill']]
    )
  } finally {
    cleanup()
  }
})

test('a package that wraps a CLI is a plugin and names its command', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'douyin'), {
      name: 'pi-douyin',
      pi: {
        skills: ['./skills'],
        cli: {
          command: 'douyin-open-cli',
          install: 'Install the official CLI.',
          login: 'douyin-open-cli auth login',
          status: 'douyin-open-cli auth status'
        }
      }
    })
    packageAt(path.join(plugins, 'xhs'), {
      name: 'pi-xiaohongshu',
      pi: { skills: ['./skills'], cli: { command: 'xhs', install: 'npm install -g xhs-cli' } }
    })
    const packages = await listLocalPackages(plugins)
    const douyin = packages.find((pkg) => pkg.entry.name === 'pi-douyin')
    assert.equal(douyin?.entry.kind, 'plugin')
    assert.equal(douyin?.entry.cli?.command, 'douyin-open-cli')
    assert.equal(douyin?.entry.cli?.login, 'douyin-open-cli auth login')
    assert.equal(douyin?.entry.cli?.status, 'douyin-open-cli auth status')
    const xhs = packages.find((pkg) => pkg.entry.name === 'pi-xiaohongshu')
    assert.equal(xhs?.entry.kind, 'plugin')
    assert.equal(xhs?.entry.cli?.command, 'xhs')
    assert.equal(xhs?.entry.cli?.install, 'npm install -g xhs-cli')
  } finally {
    cleanup()
  }
})

test('an invalid CLI declaration is ignored, and the package stays a skill', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'broken-cli'), {
      name: 'pi-broken-cli',
      pi: { skills: ['./skills'], cli: { command: 'bad\ncommand' } }
    })
    packageAt(path.join(plugins, 'missing-cli'), {
      name: 'pi-missing-cli',
      pi: { skills: ['./skills'], cli: { install: 'npm i -g xhs-cli' } }
    })
    const packages = await listLocalPackages(plugins)
    for (const pkg of packages) {
      assert.equal(pkg.entry.cli, undefined)
      assert.equal(pkg.entry.kind, 'skill')
    }
  } finally {
    cleanup()
  }
})

test('an id resolves only to a folder the scan produced', async () => {
  const { plugins, cleanup } = fixture()
  try {
    packageAt(path.join(plugins, 'mermaid'), {
      name: 'pi-mermaid-plugin',
      pi: { extensions: ['./extensions/mermaid.ts'] }
    })
    assert.equal((await findLocalPackage('LOCAL:PI-MERMAID-PLUGIN', plugins))?.dir, path.resolve(plugins, 'mermaid'))
    assert.equal(await findLocalPackage('local:../mermaid', plugins), undefined)
    assert.equal(await findLocalPackage('pi-mermaid-plugin', plugins), undefined)
    assert.equal(await findLocalPackage('local:missing', plugins), undefined)
  } finally {
    cleanup()
  }
})

test('a missing plugins folder is an empty shelf, not an error', async () => {
  const { root, cleanup } = fixture()
  try {
    assert.deepEqual(await listLocalPackages(path.join(root, 'nope')), [])
  } finally {
    cleanup()
  }
})

test('a local id opens the folder the scan produced, and nothing else', async () => {
  const { plugins, cleanup } = fixture()
  try {
    const dir = path.join(plugins, 'mermaid')
    packageAt(dir, { name: 'pi-mermaid-plugin', pi: { extensions: ['./extensions/mermaid.ts'] } })
    const opened: string[] = []
    const result = await openLocalPackageFolder(
      'local:pi-mermaid-plugin',
      async (folder) => {
        opened.push(folder)
        return ''
      },
      plugins
    )
    assert.equal(result.ok, true)
    assert.equal(result.path, path.resolve(dir))
    assert.deepEqual(opened, [path.resolve(dir)])

    // An id the scan did not produce is refused before the opener runs, so the
    // page cannot name a folder of its own.
    const unknown = await openLocalPackageFolder(
      'local:../outside',
      async (folder) => {
        opened.push(folder)
        return ''
      },
      plugins
    )
    assert.equal(unknown.ok, false)
    assert.deepEqual(opened, [path.resolve(dir)])

    // The system's refusal is reported with the package's own path.
    const refused = await openLocalPackageFolder('local:pi-mermaid-plugin', async () => 'No handler', plugins)
    assert.equal(refused.ok, false)
    assert.equal(refused.output, 'No handler')
  } finally {
    cleanup()
  }
})

test('a managed row opens the folder it lives in, or reveals its file', async () => {
  const { root, cleanup } = fixture()
  try {
    // A skill is a directory; an extension is a file. The same door serves the
    // managed rows Pi discovers (user:local:<file>, project:<source>, …), which
    // `findLocalPackage` never sees, and it never takes a path from the page.
    const skillDir = path.join(root, 'skills', 'pdf')
    mkdirSync(skillDir, { recursive: true })
    const extensionFile = path.join(root, 'extensions', 'notes.ts')
    mkdirSync(path.dirname(extensionFile), { recursive: true })
    writeFileSync(extensionFile, 'export default {}\n', 'utf8')
    const rows: ManagedPackage[] = [
      {
        id: 'user:local:pdf',
        name: 'pdf',
        source: skillDir,
        kind: 'skill',
        enabled: true,
        scope: 'user',
        local: true,
        path: skillDir
      },
      {
        id: 'user:local:notes.ts',
        name: 'notes',
        source: extensionFile,
        kind: 'plugin',
        enabled: true,
        scope: 'user',
        local: true,
        path: extensionFile
      }
    ]
    const opened: string[] = []
    const revealed: string[] = []
    const options = {
      list: async () => rows,
      shipped: async () => undefined,
      open: async (target: string) => {
        opened.push(target)
        return ''
      },
      reveal: (target: string) => {
        revealed.push(target)
      }
    }

    const directory = await openMarketplaceFolder('user:local:pdf', options)
    assert.equal(directory.ok, true)
    assert.equal(directory.path, skillDir)
    assert.deepEqual(opened, [skillDir])
    assert.deepEqual(revealed, [])

    const file = await openMarketplaceFolder('user:local:notes.ts', options)
    assert.equal(file.ok, true)
    assert.deepEqual(revealed, [extensionFile], 'an extension file is revealed beside its siblings')
    assert.deepEqual(opened, [skillDir], 'a file is never handed to openPath')

    const unknown = await openMarketplaceFolder('user:local:missing', options)
    assert.equal(unknown.ok, false)
    assert.deepEqual(opened, [skillDir])

    // A shipped package still opens through the same call.
    const shippedDir = path.join(root, 'plugins', 'mermaid')
    mkdirSync(shippedDir, { recursive: true })
    const shipped = await openMarketplaceFolder('local:mermaid', {
      ...options,
      shipped: async () => ({ dir: shippedDir })
    })
    assert.equal(shipped.ok, true)
    assert.equal(shipped.path, shippedDir)
    assert.deepEqual(opened, [skillDir, shippedDir])

    // A row that names nothing on this machine is refused, not guessed.
    const unanchored = await openMarketplaceFolder('project:npm:left-pad', {
      ...options,
      list: async () => [
        {
          id: 'project:npm:left-pad',
          name: 'left-pad',
          source: 'npm:left-pad',
          kind: 'package',
          enabled: true,
          scope: 'project'
        }
      ]
    })
    assert.equal(unanchored.ok, false, 'a declared-only row has no folder to open')
    assert.equal(opened.length + revealed.length, 3, 'nothing was opened or revealed for it')
  } finally {
    cleanup()
  }
})
test('parallel local package scanning preserves sorted folder order and expands multiple skills', async () => {
  const { plugins, cleanup } = fixture()
  try {
    for (const folder of ['zeta', 'alpha', 'mu']) {
      const dir = path.join(plugins, folder)
      packageAt(dir, {
        name: `pi-${folder}`,
        pi: { skills: ['./skills'] }
      })
      for (const skill of ['s-one', 's-two']) {
        mkdirSync(path.join(dir, 'skills', skill), { recursive: true })
        writeFileSync(path.join(dir, 'skills', skill, 'SKILL.md'), '---\nname: ' + skill + '\n---\n', 'utf8')
      }
      writeFileSync(path.join(dir, 'README.md'), `# ${folder}\n`, 'utf8')
    }
    const packages = await listLocalPackages(plugins)
    assert.deepEqual(
      packages.map((pkg) => pkg.id),
      ['local:pi-alpha', 'local:pi-mu', 'local:pi-zeta']
    )
    for (const pkg of packages) {
      assert.deepEqual(pkg.entry.declares?.skills?.slice().sort(), ['s-one', 's-two'])
      assert.ok(pkg.entry.readme?.startsWith('# '))
    }
  } finally {
    cleanup()
  }
})
