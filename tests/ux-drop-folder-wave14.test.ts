import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { folderPathFromDrop, localPathFromFileUri, pathFromUriList } from '../src/renderer/src/lib/drop-path'
import { translate } from '../src/renderer/src/lib/i18n'

/**
 * Wave 14: a folder dropped on the window opens as a project.
 *
 * The gesture is the one desktop apps have had for years and this one did not:
 * the only ways in were the picker, the launcher and the project dialog. A drop
 * arrives as files (whose real path only the preload can read) and as a
 * `file://` URI list; both are read, and the main process refuses anything that
 * is not a directory, because the picker is the only place that used to check.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('a file URL becomes a local path, and nothing else does', () => {
  assert.equal(localPathFromFileUri('file:///E:/projects/app'), 'E:/projects/app')
  assert.equal(localPathFromFileUri('file:///home/me/app%20one'), '/home/me/app one')
  assert.equal(localPathFromFileUri('file://server/share/folder'), '\\\\server\\share\\folder')
  assert.equal(localPathFromFileUri('https://example.com/x'), null)
  assert.equal(localPathFromFileUri('not a url'), null)
  assert.equal(localPathFromFileUri(''), null)
})

test('the drop names the first usable path', () => {
  assert.equal(pathFromUriList('# comment\nfile:///E:/one\nfile:///E:/two'), 'E:/one')
  assert.equal(pathFromUriList('file:///E:/only'), 'E:/only')
  assert.equal(pathFromUriList('https://example.com'), null)
  assert.equal(pathFromUriList(undefined), null)
  // A file's own path wins; the URI list is the next source; plain text last.
  assert.equal(
    folderPathFromDrop({ filePaths: ['E:/from-file'], uriList: 'file:///E:/from-list', text: 'E:/text' }),
    'E:/from-file'
  )
  assert.equal(folderPathFromDrop({ uriList: 'file:///E:/from-list', text: 'E:/text' }), 'E:/from-list')
  assert.equal(folderPathFromDrop({ text: '  E:/text  ' }), 'E:/text')
  assert.equal(folderPathFromDrop({ text: 'line one\nline two' }), null)
  assert.equal(folderPathFromDrop({}), null)
})

test('the window opens the dropped folder as a project', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /addEventListener\('dragover', onDragOver\)/)
  assert.match(app, /addEventListener\('dragleave', onDragLeave\)/)
  assert.match(app, /addEventListener\('drop', onDrop\)/)
  assert.match(app, /event\.defaultPrevented \|\| insideComposer\(event\.target\)/, 'a composer drop would be stolen')
  assert.match(app, /window\.pi\.fs\.pathForFile\(file\)/)
  assert.match(app, /folderPathFromDrop\(\{/, 'the drop does not read its path from the helpers')
  assert.match(app, /switchProject\(path\)/, 'the dropped folder is never opened')
  assert.match(app, /That folder could not be opened/, 'a refused folder is dropped without a word')
  assert.match(app, /className="drop-open"/)
  assert.match(app, /Drop a folder to open it as a project/)
  assert.equal(translate('Drop a folder to open it as a project', 'zh-CN'), '拖入文件夹以打开项目')

  const css = read('src/renderer/src/styles/global.css')
  assert.match(css, /\.drop-open \{[\s\S]*?position: fixed;[\s\S]*?pointer-events: none;/)
  assert.match(css, /\.drop-open__card \{/)
  assert.match(css, /\.drop-open,\n/, 'the overlay keeps its fade under reduced motion')

  // The renderer cannot stat, so the folder check lives where a workspace is
  // registered: a dropped file must not become a project.
  const ipc = read('src/main/ipc.ts')
  assert.match(ipc, /isDirectory = \(await stat\(dir\)\)\.isDirectory\(\)/)
  assert.match(ipc, /if \(!isDirectory\) throw new Error\('Choose a folder to open as a project\.'\)/)
})
