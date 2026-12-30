import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { app, ipcMain, shell } from 'electron'
import { languageForFilePath } from '../src/shared/file-languages'
import type { FileEntry } from '../src/shared/types'
import { decodeBoundedTextBuffer } from '../src/main/text-decode'
import {
  MAX_FILE_BYTES,
  listProjectImages,
  openExternalFile,
  openWorkspaceFile,
  readBoundedHandle,
  readBoundedFile,
  readFileForViewer,
  readFileForViewerResult,
  readImageDataUrl,
  fileSizeForViewer,
  registerIpc,
  resolveWorkspacePath
} from '../src/main/ipc'
import type { IpcContext } from '../src/main/ipc'
import {
  createDeniedExternalChecker,
  isBlockedWindowsExternalPath,
  isDeniedExternalFile,
  isDeniedStorePath,
  normalizeAgentDirectory,
  normalizeViewerPath,
  withoutWindowsNamespacePrefix
} from '../src/main/workspace-files'
import { getFileSearchStats, invalidateFileSearchWalk, searchWorkspaceFiles } from '../src/main/file-search'

/**
 * Register the IPC handlers over the test Electron mock.
 *
 * `fs:searchText` and `settings:patch` are handlers, not exported functions,
 * so the only door to them in a unit test is the same `ipcMain` the app uses.
 */
function registerTestIpc(context: Partial<IpcContext>): (channel: string, event: unknown, ...args: unknown[]) => Promise<any> {
  const harness = ipcMain as unknown as {
    _reset: () => void
    _invoke: (channel: string, event: unknown, ...args: unknown[]) => Promise<any>
  }
  harness._reset()
  registerIpc(context as IpcContext)
  return harness._invoke
}

function viewerContext(workspacePath: string): IpcContext {
  return {
    settings: {
      get: () => ({
        activeWorkspaceId: 'project',
        workspaces: [{ id: 'project', path: workspacePath }]
      })
    }
  } as unknown as IpcContext
}

test('search skips binary UTF-8 before decoding but preserves viewer content and UTF-16', () => {
  const bytes = Buffer.from('needle' + 'x'.repeat(64 * 1024) + '\0')
  assert.equal(decodeBoundedTextBuffer(bytes), bytes.toString('utf8'))
  assert.equal(decodeBoundedTextBuffer(bytes, 'search'), '')
  assert.equal(decodeBoundedTextBuffer(Buffer.from('\ufeffneedle\0'), 'search'), '')
  const script = Buffer.from('\ufeffneedle', 'utf16le')
  assert.equal(decodeBoundedTextBuffer(script, 'search'), 'needle')
  assert.equal(decodeBoundedTextBuffer(script.swap16(), 'search'), 'needle')
  const binary = Buffer.from('\ufeffneedle\0', 'utf16le')
  assert.equal(decodeBoundedTextBuffer(binary, 'search'), '')
  assert.equal(decodeBoundedTextBuffer(binary.swap16(), 'search'), '')
})

test('readBoundedFile reads entire small file without truncation', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-fs-test-'))
  try {
    const file = path.join(dir, 'small.txt')
    const sampleText = 'This is a small file content for testing.\nLine 2.\n'
    writeFileSync(file, sampleText, 'utf8')

    const result = await readBoundedFile(file)
    assert.ok(result)
    assert.equal(result.truncated, false)
    assert.equal(result.size, Buffer.byteLength(sampleText, 'utf8'))
    assert.equal(result.content, sampleText)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test('readBoundedFile on large file (> 512KB) reads only MAX_FILE_BYTES without loading full file', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-fs-test-'))
  try {
    const file = path.join(dir, 'large.bin')
    // Create a 1MB file
    const oneMb = 1024 * 1024
    const largeBuffer = Buffer.alloc(oneMb, 0x41) // 'A'
    // Put a distinct marker at the beginning and past the 512KB mark
    largeBuffer.write('START_MARKER', 0, 'utf8')
    largeBuffer.write('PAST_LIMIT_MARKER', MAX_FILE_BYTES + 100, 'utf8')
    writeFileSync(file, largeBuffer)

    const result = await readBoundedFile(file)
    assert.ok(result)
    assert.equal(result.truncated, true)
    assert.equal(result.size, oneMb)
    // The returned content byte length must be at most MAX_FILE_BYTES
    assert.equal(Buffer.byteLength(result.content, 'utf8'), MAX_FILE_BYTES)
    // Must contain start marker
    assert.ok(result.content.startsWith('START_MARKER'))
    // Must NOT contain marker past 512KB limit
    assert.equal(result.content.includes('PAST_LIMIT_MARKER'), false)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test('readBoundedFile on 0-byte file returns empty content with truncated: false', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-fs-test-'))
  try {
    const file = path.join(dir, 'empty.txt')
    writeFileSync(file, '')

    const result = await readBoundedFile(file)
    assert.ok(result)
    assert.equal(result.truncated, false)
    assert.equal(result.size, 0)
    assert.equal(result.content, '')
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test('readBoundedFile returns null on missing file or directory', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-fs-test-'))
  try {
    assert.equal(await readBoundedFile(path.join(dir, 'nonexistent.txt')), null)
    // Testing on a directory should return null
    assert.equal(await readBoundedFile(dir), null)
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test('readBoundedHandle marks an in-place file change during the read as truncated', async () => {
  let changed = false
  const handle = {
    async stat() {
      return {
        size: 3n,
        mtimeNs: changed ? 2n : 1n,
        ctimeNs: changed ? 2n : 1n,
        isFile: () => true
      }
    },
    async read(buffer: Buffer, offset: number, length: number) {
      const bytesRead = Buffer.from(changed ? 'new' : 'old').copy(buffer, offset, 0, length)
      changed = true
      return { bytesRead, buffer }
    }
  } as unknown as import('node:fs/promises').FileHandle

  const result = await readBoundedHandle(handle, 16)
  assert.deepEqual(result, { content: 'old', truncated: true, size: 3 })
})

test('openWorkspaceFile reads from the verified handle after the pathname is replaced', async () => {
  const temp = realpathSync(os.tmpdir())
  const workspace = mkdtempSync(path.join(temp, 'pi-desktop-stable-handle-'))
  const file = path.join(workspace, 'notes.txt')
  const moved = path.join(workspace, 'original.txt')
  try {
    writeFileSync(file, 'workspace content')
    const opened = await openWorkspaceFile(workspace, 'notes.txt')
    assert.ok(opened)
    assert.equal(opened.target, realpathSync(file))

    renameSync(file, moved)
    writeFileSync(file, 'replacement content')
    try {
      assert.equal(await opened.handle.readFile('utf8'), 'workspace content')
    } finally {
      await opened.handle.close()
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('workspace access allows names beginning with two dots but rejects parent traversal', async () => {
  const temp = realpathSync(os.tmpdir())
  const parent = mkdtempSync(path.join(temp, 'pi-desktop-dot-name-'))
  const workspace = path.join(parent, 'workspace')
  const file = path.join(workspace, '..notes.txt')
  const outside = path.join(parent, 'private.txt')
  mkdirSync(workspace)
  try {
    writeFileSync(file, 'inside workspace')
    writeFileSync(outside, 'outside workspace')

    assert.equal(await resolveWorkspacePath(workspace, '..notes.txt'), realpathSync(file))
    const opened = await openWorkspaceFile(workspace, '..notes.txt')
    assert.ok(opened)
    try {
      assert.equal(await opened.handle.readFile('utf8'), 'inside workspace')
    } finally {
      await opened.handle.close()
    }
    assert.equal(await resolveWorkspacePath(workspace, path.join('..', path.basename(outside))), null)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('listProjectImages finds every picture in one walk and skips excluded folders', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-'))
  try {
    mkdirSync(path.join(dir, 'assets'), { recursive: true })
    mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
    writeFileSync(path.join(dir, 'assets', 'logo.PNG'), 'png')
    writeFileSync(path.join(dir, 'assets', 'photo.jpg'), 'jpg')
    writeFileSync(path.join(dir, 'readme.md'), 'text')
    writeFileSync(path.join(dir, 'node_modules', 'dependency.png'), 'png')

    const result = await listProjectImages(dir)
    assert.deepEqual(
      result.entries.map((entry) => entry.path),
      [
        path.join(dir, 'assets', 'logo.PNG'),
        path.join(dir, 'assets', 'photo.jpg')
      ]
    )
    assert.equal(result.entries.every((entry) => entry.kind === 'file'), true)
    assert.equal(result.truncated, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listProjectImages reports an unreadable root as truncated', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-unreadable-'))
  const rootFile = path.join(dir, 'not-a-directory')
  writeFileSync(rootFile, 'workspace root is not a directory', 'utf8')
  try {
    const result = await listProjectImages(rootFile)
    assert.deepEqual(result.entries, [])
    assert.equal(result.truncated, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listProjectImages stops when its caller supersedes the walk', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-cancel-'))
  try {
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(path.join(dir, `image-${index}.png`), 'png')
    }
    const complete = await listProjectImages(dir)
    let checks = 0
    const cancelled = await listProjectImages(dir, 100, () => ++checks > 3)

    assert.equal(complete.entries.length, 8)
    assert.ok(checks >= 4)
    assert.ok(cancelled.entries.length < complete.entries.length)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listProjectImages reports when its result limit is reached', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-limit-'))
  try {
    for (let index = 0; index < 3; index += 1) {
      writeFileSync(path.join(dir, `image-${index}.png`), 'png')
    }
    const result = await listProjectImages(dir, 2)
    assert.equal(result.entries.length, 2)
    assert.equal(result.truncated, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listProjectImages reports when the depth limit omits deeper folders', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-depth-'))
  try {
    let nested = dir
    for (let depth = 0; depth <= 12; depth += 1) {
      nested = path.join(nested, `level-${depth}`)
      mkdirSync(nested)
    }
    writeFileSync(path.join(nested, 'hidden.png'), 'png')

    const result = await listProjectImages(dir)
    assert.deepEqual(result.entries, [])
    assert.equal(result.truncated, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readImageDataUrl applies a caller byte limit and never exceeds the full-image limit', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-image-size-'))
  const file = path.join(dir, 'small.png')
  const oversized = path.join(dir, 'oversized.png')
  try {
    writeFileSync(file, '12345')
    writeFileSync(oversized, '')
    truncateSync(oversized, 24 * 1024 * 1024 + 1)
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'test-workspace',
          workspaces: [{ id: 'test-workspace', path: dir }]
        })
      }
    } as unknown as IpcContext

    assert.equal(await readImageDataUrl(context, 'small.png', 4), null)
    assert.equal(await readImageDataUrl(context, 'small.png', 5), 'data:image/png;base64,MTIzNDU=')
    assert.equal(await readImageDataUrl(context, 'small.png', Number.MAX_SAFE_INTEGER), 'data:image/png;base64,MTIzNDU=')
    assert.equal(await readImageDataUrl(context, 'oversized.png', Number.MAX_SAFE_INTEGER), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readImageDataUrl spans registered projects but nothing outside them', async () => {
  const temp = realpathSync(os.tmpdir())
  const activeDir = mkdtempSync(path.join(temp, 'pi-desktop-image-active-'))
  const otherDir = mkdtempSync(path.join(temp, 'pi-desktop-image-other-'))
  const outsideDir = mkdtempSync(path.join(temp, 'pi-desktop-image-outside-'))
  try {
    const otherImage = path.join(otherDir, 'private.png')
    writeFileSync(otherImage, 'private')
    const outsideImage = path.join(outsideDir, 'stranger.png')
    writeFileSync(outsideImage, 'stranger')
    writeFileSync(path.join(activeDir, 'own.png'), '12345')
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'active',
          workspaces: [
            { id: 'active', path: activeDir },
            { id: 'other', path: otherDir }
          ]
        })
      }
    } as unknown as IpcContext

    // The active project answers.
    assert.equal(await readImageDataUrl(context, 'own.png'), 'data:image/png;base64,MTIzNDU=')
    // A picture a nested project's transcript refers to still renders: the other
    // project is registered, so it is read through the same verified handle.
    assert.equal(await readImageDataUrl(context, otherImage), 'data:image/png;base64,cHJpdmF0ZQ==')
    // A folder outside every registered project is still refused.
    assert.equal(await readImageDataUrl(context, outsideImage), null)
  } finally {
    rmSync(activeDir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('workspace reads reject symlink targets outside the workspace', async (t) => {
  const parent = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-workspace-link-'))
  const workspace = path.join(parent, 'workspace')
  const outside = path.join(parent, 'outside')
  mkdirSync(workspace)
  mkdirSync(outside)
  const image = path.join(outside, 'private.png')
  writeFileSync(image, 'private image bytes')
  const link = path.join(workspace, 'external')

  try {
    try {
      symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip(`directory links are unavailable (${code})`)
        return
      }
      throw error
    }

    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'test-workspace',
          workspaces: [{ id: 'test-workspace', path: workspace }]
        })
      }
    } as unknown as IpcContext
    assert.equal(await resolveWorkspacePath(workspace, path.join('external', 'private.png')), null)
    assert.equal(await openWorkspaceFile(workspace, path.join('external', 'private.png')), null)
    assert.equal(await readImageDataUrl(context, path.join('external', 'private.png')), null)
    assert.equal(await resolveWorkspacePath(workspace, ''), realpathSync(workspace))
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('workspace reads reject hard links to files outside the workspace', async (t) => {
  const parent = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'pi-desktop-workspace-hardlink-'))
  const workspace = path.join(parent, 'workspace')
  mkdirSync(workspace)
  const outside = path.join(parent, 'private.png')
  const alias = path.join(workspace, 'alias.png')
  writeFileSync(outside, 'private image bytes')

  try {
    try {
      linkSync(outside, alias)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
        t.skip(`hard links are unavailable (${code})`)
        return
      }
      throw error
    }

    assert.equal(await openWorkspaceFile(workspace, 'alias.png'), null)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('decodeBoundedTextBuffer and readBoundedFile decode UTF-16LE/BE and UTF-8 BOM scripts cleanly', async () => {
  const script = '$name = "Pi Desktop"\r\nWrite-Host "你好 $name"\r\n'
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(script, 'utf8')])
  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script, 'utf16le')])
  const utf16BePayload = Buffer.from(script, 'utf16le').swap16()
  const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BePayload])

  assert.equal(decodeBoundedTextBuffer(utf8Bom), script)
  assert.equal(decodeBoundedTextBuffer(utf16Le), script)
  assert.equal(decodeBoundedTextBuffer(utf16Be), script)
  // Odd truncated UTF-16BE buffer must not throw on swap16
  assert.equal(decodeBoundedTextBuffer(Buffer.concat([utf16Be, Buffer.from([0x00])])), script)

  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-bom-ps1-'))
  try {
    const leFile = path.join(dir, 'deploy-le.ps1')
    const bomFile = path.join(dir, 'deploy-utf8bom.ps1')
    writeFileSync(leFile, utf16Le)
    writeFileSync(bomFile, utf8Bom)

    const leResult = await readBoundedFile(leFile)
    const bomResult = await readBoundedFile(bomFile)
    assert.equal(leResult?.content, script)
    assert.equal(bomResult?.content, script)
    assert.equal(languageForFilePath('C:\\work\\deploy.psm1'), 'powershell')
    assert.equal(languageForFilePath('Dockerfile.release'), 'dockerfile')
    assert.equal(languageForFilePath('__proto__'), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readFileForViewer opens a .mjs file outside every registered project', async () => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-viewer-project-'))
  const outside = mkdtempSync(path.join(temp, 'pi-desktop-viewer-outside-'))
  try {
    const file = path.join(outside, 'extension.mjs')
    const text = 'export const outside = true\n'
    writeFileSync(file, text)
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'project',
          workspaces: [{ id: 'project', path: project }]
        })
      }
    } as unknown as IpcContext

    const content = await readFileForViewer(context, file)
    assert.ok(content)
    assert.equal(content.path, path.resolve(file))
    assert.equal(content.content, text)
    assert.equal(content.truncated, false)
    // The viewer highlights it as the JavaScript it is, not as plain text.
    assert.equal(content.language, 'javascript')

    // A relative path is not a file the reader "named"; nothing outside the
    // projects is resolved against the process's own working directory.
    assert.equal(await readFileForViewer(context, 'extension.mjs'), null)
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('fileSizeForViewer answers a produced file’s size without reading its bytes', async () => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-viewer-size-'))
  try {
    const inside = path.join(project, 'report.md')
    writeFileSync(inside, 'x'.repeat(4096))
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'project',
          workspaces: [{ id: 'project', path: project }]
        })
      }
    } as unknown as IpcContext

    assert.equal(await fileSizeForViewer(context, inside), 4096)
    // The same doors as the read: a folder and a missing file answer nothing,
    // and a relative name resolves against the project it belongs to.
    assert.equal(await fileSizeForViewer(context, project), null)
    assert.equal(await fileSizeForViewer(context, path.join(project, 'missing.md')), null)
    assert.equal(await fileSizeForViewer(context, 'report.md'), 4096)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('readFileForViewer keeps a hard-linked workspace file refused and still reads its own external name', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const parent = mkdtempSync(path.join(temp, 'pi-desktop-viewer-hardlink-'))
  const project = path.join(parent, 'project')
  mkdirSync(project)
  const outside = path.join(parent, 'private.mjs')
  const alias = path.join(project, 'alias.mjs')
  writeFileSync(outside, 'export const privateFile = true\n')
  try {
    const context = viewerContext(project)

    // A file outside every project reads by its own name while it has one.
    const direct = await readFileForViewer(context, outside)
    assert.ok(direct)
    assert.equal(direct.content, 'export const privateFile = true\n')

    try {
      linkSync(outside, alias)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
        t.skip(`hard links are unavailable (${code})`)
        return
      }
      throw error
    }

    // The alias is inside the project, so the workspace gate's hard-link
    // refusal stands: a file with a second name proves nothing about what the
    // project contains.
    assert.equal(await readFileForViewer(context, alias), null)

    // The path the reader named is outside every project, and the external
    // door makes no containment claim: its identity re-stat proves the opened
    // handle is the file that name names, a property a second name cannot
    // change. It reads, and so does the door itself.
    const again = await readFileForViewer(context, outside)
    assert.ok(again)
    assert.equal(again.content, 'export const privateFile = true\n')
    const opened = await openExternalFile(outside)
    assert.ok(opened)
    await opened.handle.close()
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('readFileForViewer reads a file of another registered project', async () => {
  const temp = realpathSync(os.tmpdir())
  const active = mkdtempSync(path.join(temp, 'pi-desktop-viewer-active-'))
  const other = mkdtempSync(path.join(temp, 'pi-desktop-viewer-other-'))
  try {
    const file = path.join(other, 'nested.mjs')
    writeFileSync(file, 'export {}\n')
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'active',
          workspaces: [
            { id: 'active', path: active },
            { id: 'other', path: other }
          ]
        })
      }
    } as unknown as IpcContext

    const content = await readFileForViewer(context, file)
    assert.ok(content)
    assert.equal(content.content, 'export {}\n')
  } finally {
    rmSync(active, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test('the viewer resolves the path shapes Pi reports the way Pi resolved them', () => {
  // Pi's `resolveToCwd` drops the `@` file-reference marker and `normalizePath`
  // expands `~` and `file://` URLs and rewrites unicode spaces; the viewer
  // reads the file the tool actually opened, so it must read them the same way.
  assert.equal(normalizeViewerPath('@src/a.mjs', path.join(os.homedir(), 'x')), 'src/a.mjs')
  assert.equal(normalizeViewerPath('~', '/tmp/project'), os.homedir())
  assert.equal(normalizeViewerPath('~/notes.md', '/tmp/project'), path.join(os.homedir(), 'notes.md'))
  assert.equal(normalizeViewerPath('a\u00A0b.mjs', '/tmp/project'), 'a b.mjs')
  assert.equal(normalizeViewerPath('', '/tmp/project'), null)
  if (process.platform !== 'win32') {
    // On POSIX the shell spellings are ordinary paths, and staying literal is the point.
    assert.equal(normalizeViewerPath('/e/tmp/x.mjs', '/tmp/project'), '/e/tmp/x.mjs')
    assert.equal(normalizeViewerPath('/tmp/x.mjs', '/tmp/project'), '/tmp/x.mjs')
    assert.equal(normalizeViewerPath('scripts/a.mjs', '/tmp/project'), 'scripts/a.mjs')
    assert.equal(normalizeViewerPath('file:///tmp/x.mjs', '/tmp/project'), '/tmp/x.mjs')
    return
  }
  // A Git Bash / MSYS / Cygwin / WSL spelling names its drive path.
  assert.equal(normalizeViewerPath('/e/tmp/probe.mjs', 'C:\\project'), 'E:\\tmp\\probe.mjs')
  assert.equal(normalizeViewerPath('/mnt/e/tmp/probe.mjs', 'C:\\project'), 'E:\\tmp\\probe.mjs')
  assert.equal(normalizeViewerPath('/cygdrive/e/tmp/probe.mjs', 'C:\\project'), 'E:\\tmp\\probe.mjs')
  // A rooted path with no drive was resolved by Pi against the conversation's
  // folder, so it belongs to that folder's drive — not the app's launch folder.
  assert.equal(normalizeViewerPath('/tmp/probe.mjs', 'E:\\tools\\magpie'), 'E:\\tmp\\probe.mjs')
  assert.equal(normalizeViewerPath('/tmp/probe.mjs', ''), path.resolve(process.cwd(), '/tmp/probe.mjs'))
  // A drive path and a relative path are not rewritten, and a share is left
  // for the external door's own refusal.
  assert.equal(normalizeViewerPath('E:/tools/magpie/a.mjs', 'C:\\project'), 'E:/tools/magpie/a.mjs')
  assert.equal(normalizeViewerPath('scripts/a.mjs', 'E:\\project'), 'scripts/a.mjs')
  assert.equal(normalizeViewerPath('\\\\host\\share\\a.mjs', 'E:\\project'), '\\\\host\\share\\a.mjs')
  assert.equal(normalizeViewerPath('file:///E:/tmp/x.mjs', 'C:\\project'), 'E:\\tmp\\x.mjs')
})

test('a failed viewer read says which failure it was', async () => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-viewer-reasons-'))
  const agent = mkdtempSync(path.join(temp, 'pi-desktop-viewer-reasons-agent-'))
  mkdirSync(path.join(project, 'folder'))
  writeFileSync(path.join(project, 'note.txt'), 'hello\n', 'utf8')
  writeFileSync(path.join(agent, 'auth.json'), '{"token":"secret"}\n', 'utf8')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agent
  try {
    const context = viewerContext(project)
    const ok = await readFileForViewerResult(context, path.join(project, 'note.txt'))
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.equal(ok.file.content, 'hello\n')
      assert.equal(ok.file.language, 'text')
    }
    // A row or a change entry can outlive the file it names.
    assert.deepEqual(await readFileForViewerResult(context, path.join(project, 'gone.txt')), {
      ok: false,
      reason: 'missing'
    })
    // A folder read is a folder, not a wrecked file — this is the shape a
    // junction row used to take.
    assert.deepEqual(await readFileForViewerResult(context, path.join(project, 'folder')), {
      ok: false,
      reason: 'folder'
    })
    // The agent's own stores are refused, and the refusal is not "missing".
    assert.deepEqual(await readFileForViewerResult(context, path.join(agent, 'auth.json')), {
      ok: false,
      reason: 'blocked'
    })
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(project, { recursive: true, force: true })
    rmSync(agent, { recursive: true, force: true })
  }
})

test('the file tree lists a link by what its target is', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-tree-links-'))
  const outside = mkdtempSync(path.join(temp, 'pi-desktop-tree-links-outside-'))
  mkdirSync(path.join(project, 'real-folder'))
  writeFileSync(path.join(project, 'real-file.txt'), 'target\n', 'utf8')
  writeFileSync(path.join(project, 'plain.txt'), 'plain\n', 'utf8')
  writeFileSync(path.join(outside, 'private.txt'), 'outside\n', 'utf8')
  const createLink = (target: string, link: string, type: 'junction' | 'dir' | 'file'): (string | null) => {
    try {
      symlinkSync(target, link, type)
      return null
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') return code
      throw error
    }
  }
  try {
    // The two kinds of link need different privileges on Windows: a junction
    // is created unprivileged, a file symlink is not. They are attempted
    // separately so one refusal cannot skip the other's assertions.
    const folderLinkError = createLink(
      path.join(project, 'real-folder'),
      path.join(project, 'folder-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    const fileLinkError = createLink(
      path.join(project, 'real-file.txt'),
      path.join(project, 'file-link.txt'),
      'file'
    )
    const outsideLinkError = createLink(
      outside,
      path.join(project, 'outside-link'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    if (folderLinkError && fileLinkError && outsideLinkError) {
      t.skip(`links are unavailable (${folderLinkError})`)
      return
    }
    const invoke = registerTestIpc({
      supervisor: {},
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: project }] })
      },
      getWindow: () => null,
      terminals: {}
    })

    const listing = await invoke('fs:list', {}, project)
    const entries = listing.entries as FileEntry[]
    const byName = new Map(entries.map((entry) => [entry.name, entry]))
    // A junction to a folder is a folder row: clicking it expands, instead of
    // handing a directory to the preview as a file that cannot be read.
    if (!folderLinkError) {
      assert.equal(byName.get('folder-link')?.kind, 'directory')
      // The read of the folder row agrees with the listing, and the wire
      // carries the reason rather than a bare null.
      assert.deepEqual(await invoke('fs:read', {}, path.join(project, 'folder-link')), {
        ok: false,
        reason: 'folder'
      })
    }
    if (!fileLinkError) {
      assert.equal(byName.get('file-link.txt')?.kind, 'file')
      assert.equal(byName.get('file-link.txt')?.size, Buffer.byteLength('target\n'))
    }
    // A linked folder outside the project is a folder row, and expanding it
    // says why — it must not read as an empty folder.
    if (!outsideLinkError) {
      assert.equal(byName.get('outside-link')?.kind, 'directory')
      await assert.rejects(
        invoke('fs:list', {}, path.join(project, 'outside-link')),
        /outside the project/
      )
    }
    // The resolved kind decides the sort: every folder before every file.
    const kinds = entries.map((entry) => entry.kind)
    assert.deepEqual(kinds, [...kinds.filter((kind) => kind === 'directory'), ...kinds.filter((kind) => kind === 'file')])
    assert.deepEqual(await invoke('fs:read', {}, path.join(project, 'gone.txt')), {
      ok: false,
      reason: 'missing'
    })
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a Git Bash spelling of a real file is read through the viewer', async () => {
  if (process.platform !== 'win32') return
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-viewer-msys-'))
  const note = path.join(project, 'note.txt')
  writeFileSync(note, 'from the shell path\n', 'utf8')
  try {
    // Pi's shell reports a drive path as `/c/...`; the same file must come
    // back when it is named that way, which only holds if the read door
    // normalizes before it opens anything.
    const drive = note.slice(0, 2).toLowerCase()
    const spelled = `/${drive[0]}${note.slice(2).replaceAll('\\', '/')}`
    const result = await readFileForViewerResult(viewerContext(project), spelled)
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.file.content, 'from the shell path\n')
      assert.equal(result.file.path, realpathSync(note))
    }
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('openExternalFile reads only absolute, non-device paths', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-external-'))
  try {
    const file = path.join(dir, 'note.mjs')
    writeFileSync(file, 'export {}\n')
    const opened = await openExternalFile(file)
    assert.ok(opened)
    try {
      assert.equal(await opened.handle.readFile('utf8'), 'export {}\n')
    } finally {
      await opened.handle.close()
    }
    assert.equal(await openExternalFile('note.mjs'), null)
    assert.equal(await openExternalFile(dir), null)
    if (process.platform === 'win32') {
      // A device name is not a file even when a drive path contains it.
      assert.equal(await openExternalFile(path.join(dir, 'CON')), null)
      assert.equal(await openExternalFile(path.join(dir, 'COM1.txt')), null)
      assert.equal(await openExternalFile(path.join(dir, 'NUL')), null)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('openWorkspaceFile with preResolvedRoot keeps containment and rejects escaping links', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const parent = mkdtempSync(path.join(temp, 'pi-desktop-preroot-'))
  const workspace = path.join(parent, 'workspace')
  const outside = path.join(parent, 'outside.txt')
  const inside = path.join(workspace, 'inside.txt')
  mkdirSync(workspace)
  writeFileSync(outside, 'secret')
  writeFileSync(inside, 'hello')
  try {
    const realRoot = realpathSync(workspace)
    const opened = await openWorkspaceFile(workspace, 'inside.txt', realRoot)
    assert.ok(opened)
    try {
      const result = await readBoundedHandle(opened.handle, 1024, undefined, opened.stats)
      assert.equal(result?.content, 'hello')
      assert.equal(result?.truncated, false)
      writeFileSync(inside, 'hello again')
      const changed = await readBoundedHandle(opened.handle, 1024, undefined, opened.stats)
      assert.equal(changed?.truncated, true)
    } finally {
      await opened.handle.close()
    }
    assert.equal(await openWorkspaceFile(workspace, '../outside.txt', realRoot), null)

    try {
      linkSync(outside, path.join(workspace, 'hard.txt'))
      assert.equal(await openWorkspaceFile(workspace, 'hard.txt', realRoot), null)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP' && code !== 'EXDEV') throw error
      t.diagnostic(`hard links unavailable (${code})`)
    }
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('the Windows path guard refuses devices, streams and shares', () => {
  // The shape test is pure, so it is pinned on every platform even though only
  // a Windows run applies it before a filesystem call.
  assert.equal(isBlockedWindowsExternalPath('\\\\host\\share\\notes.md'), true)
  assert.equal(isBlockedWindowsExternalPath('C:\\work:stream'), true)
  assert.equal(isBlockedWindowsExternalPath('C:\\work\\CON'), true)
  assert.equal(isBlockedWindowsExternalPath('C:\\work\\LPT1.txt'), true)
  assert.equal(isBlockedWindowsExternalPath('C:\\work\\notes.md'), false)
  assert.equal(isBlockedWindowsExternalPath('notes.md'), true)
  // `readlink` reports a junction's target in the `\\?\` namespace; the guard
  // must see the real path behind the prefix, or a UNC target would not look
  // like the share it is before the listing follows it.
  assert.equal(withoutWindowsNamespacePrefix('\\\\?\\E:\\work\\notes.md'), 'E:\\work\\notes.md')
  assert.equal(withoutWindowsNamespacePrefix('\\\\?\\UNC\\host\\share'), '\\\\host\\share')
  assert.equal(withoutWindowsNamespacePrefix('\\??\\E:\\work\\notes.md'), 'E:\\work\\notes.md')
  assert.equal(withoutWindowsNamespacePrefix('E:\\work\\notes.md'), 'E:\\work\\notes.md')
  assert.equal(
    isBlockedWindowsExternalPath(withoutWindowsNamespacePrefix('\\\\?\\UNC\\host\\share')),
    true
  )
  assert.equal(
    isBlockedWindowsExternalPath(withoutWindowsNamespacePrefix('\\\\?\\E:\\work\\notes.md')),
    false
  )
})

test('readFileForViewer refuses the agent and app secret stores by file identity', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-secrets-project-'))
  const agent = mkdtempSync(path.join(temp, 'pi-desktop-secrets-agent-'))
  const userData = mkdtempSync(path.join(temp, 'pi-desktop-secrets-userdata-'))
  const outside = mkdtempSync(path.join(temp, 'pi-desktop-secrets-outside-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousUserData = process.env.PI_DESKTOP_USER_DATA
  process.env.PI_CODING_AGENT_DIR = agent
  process.env.PI_DESKTOP_USER_DATA = userData
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (previousUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA
    else process.env.PI_DESKTOP_USER_DATA = previousUserData
    rmSync(project, { recursive: true, force: true })
    rmSync(agent, { recursive: true, force: true })
    rmSync(userData, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  const context = {
    settings: {
      get: () => ({
        activeWorkspaceId: 'project',
        workspaces: [{ id: 'project', path: project }]
      })
    }
  } as unknown as IpcContext

  // A link is the same file, not a new one; whichever name the reader asks
  // by, the bytes are a credential store.
  const skipLink = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV'
  }

  for (const name of ['auth.json', 'mcp.json', 'models.json', 'models.desktop.json']) {
    const secret = path.join(agent, name)
    writeFileSync(secret, `{"secret":"${name}"}`, 'utf8')
    assert.equal(await readFileForViewer(context, secret), null, `${name} is a secret store`)
    // A differently-cased spelling names the same file on Windows (elsewhere it
    // is simply a missing file and the answer is the same).
    assert.equal(await readFileForViewer(context, path.join(agent, name.toUpperCase())), null)

    const link = path.join(outside, `${name}.link`)
    try {
      symlinkSync(secret, link, 'file')
      assert.equal(await readFileForViewer(context, link), null, `a link to ${name} is refused`)
    } catch (error) {
      if (!skipLink(error)) throw error
    }
    const hard = path.join(outside, `${name}.hard`)
    try {
      linkSync(secret, hard)
      assert.equal(await readFileForViewer(context, hard), null, `a hard link to ${name} is refused`)
    } catch (error) {
      if (!skipLink(error)) throw error
    }
  }

  // The app's own stores travel the same door.
  for (const name of ['im-channels.json', 'remote-access.json']) {
    const secret = path.join(userData, name)
    writeFileSync(secret, '{"token":"secret"}', 'utf8')
    assert.equal(await readFileForViewer(context, secret), null, `${name} is a secret store`)
  }

  // The refusal is the stores, not the outside-project door: an ordinary file
  // Pi wrote under the user's home still reads.
  const note = path.join(outside, 'extension.mjs')
  writeFileSync(note, 'export const outside = true\n', 'utf8')
  const content = await readFileForViewer(context, note)
  assert.ok(content)
  assert.equal(content.content, 'export const outside = true\n')
})

test('readFileForViewer refuses a Windows path shape before resolving it', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows path shapes only reach the filesystem probe on Windows')
    return
  }
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-blocked-shape-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const context = {
    settings: {
      get: () => ({
        activeWorkspaceId: 'project',
        workspaces: [{ id: 'project', path: project }]
      })
    }
  } as unknown as IpcContext

  // The containment probe realpaths a path outside every project; a share or a
  // stream must be refused before that call, so the mocked resolver must never
  // run.
  const originalRealpath = fsPromises.realpath
  let realpaths = 0
  const tracked = t.mock.method(fsPromises, 'realpath', (async (target: string) => {
    realpaths += 1
    return originalRealpath(target)
  }) as typeof fsPromises.realpath)
  syncBuiltinESMExports()
  try {
    assert.equal(await readFileForViewer(context, '\\\\host\\share\\notes.md'), null)
    assert.equal(await readFileForViewer(context, 'C:\\work:stream'), null)
    assert.equal(realpaths, 0, 'a blocked shape must not reach realpath')
  } finally {
    tracked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('PI_CODING_AGENT_DIR is normalized the way Pi resolves it', () => {
  // Pi's getAgentDir runs the value through normalizePath: `~` is the home
  // folder, a Git Bash/WSL drive path is a Windows path, a file URL is a path.
  // A static denial list that only calls path.resolve misses all of them.
  const home = os.homedir()
  assert.equal(normalizeAgentDirectory(path.join(home, '.pi', 'agent')), path.resolve(home, '.pi', 'agent'))
  assert.equal(normalizeAgentDirectory('~'), path.resolve(home))
  assert.equal(normalizeAgentDirectory('~/pi-work/agent'), path.resolve(path.join(home, 'pi-work', 'agent')))
  assert.equal(
    normalizeAgentDirectory(pathToFileURL(path.join(home, 'pi-work', 'agent')).href),
    path.resolve(path.join(home, 'pi-work', 'agent'))
  )
  // A relative value is resolved by Pi against each conversation's working
  // folder — not by this list; it comes back uncovered.
  assert.equal(normalizeAgentDirectory('relative/agent'), null)
  assert.equal(normalizeAgentDirectory(''), null)
  if (process.platform === 'win32') {
    assert.equal(normalizeAgentDirectory('/c/work/agent'), path.resolve('C:\\work\\agent'))
    assert.equal(normalizeAgentDirectory('/mnt/d/work/agent'), path.resolve('D:\\work\\agent'))
    assert.equal(normalizeAgentDirectory('/cygdrive/e/agent'), path.resolve('E:\\agent'))
    assert.equal(normalizeAgentDirectory('~\\pi-work\\agent'), path.resolve(path.join(home, 'pi-work', 'agent')))
  }
})

test('the text search refuses the agent stores a project is rooted in', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const agent = mkdtempSync(path.join(temp, 'pi-desktop-agent-search-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(agent, { recursive: true, force: true })
  })
  writeFileSync(path.join(agent, 'auth.json'), '{"token":"needle-secret"}\n', 'utf8')
  writeFileSync(path.join(agent, 'notes.txt'), 'a note about needle-secret\n', 'utf8')
  const invoke = registerTestIpc({
    supervisor: {},
    settings: {
      get: () => ({ activeWorkspaceId: 'agent', workspaces: [{ id: 'agent', path: agent }] })
    },
    getWindow: () => null,
    terminals: {}
  })

  // Both the plain folder and the file URL Pi also accepts name the same
  // store; neither may show the key in a search preview.
  for (const configured of [agent, pathToFileURL(agent).href]) {
    process.env.PI_CODING_AGENT_DIR = configured
    invalidateFileSearchWalk()
    assert.equal(await readFileForViewer(viewerContext(agent), path.join(agent, 'auth.json')), null)
    const result = await invoke('fs:searchText', { sender: {} }, 'needle-secret')
    assert.deepEqual(
      result.hits.map((hit: { path: string }) => path.basename(hit.path)),
      ['notes.txt'],
      `the search opened the store for ${configured}`
    )
    // The skipped store is reported, so the list does not read as complete.
    assert.equal(result.truncated, true)
  }
})

test('readFileForViewer refuses the app copies of a secret store, not only the exact names', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const agent = mkdtempSync(path.join(temp, 'pi-desktop-store-copy-agent-'))
  const userData = mkdtempSync(path.join(temp, 'pi-desktop-store-copy-userdata-'))
  const project = mkdtempSync(path.join(temp, 'pi-desktop-store-copy-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousUserData = process.env.PI_DESKTOP_USER_DATA
  process.env.PI_CODING_AGENT_DIR = agent
  process.env.PI_DESKTOP_USER_DATA = userData
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (previousUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA
    else process.env.PI_DESKTOP_USER_DATA = previousUserData
    rmSync(agent, { recursive: true, force: true })
    rmSync(userData, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })
  const context = viewerContext(project)

  // The app stages and quarantines its own stores under a copy name: the
  // provider store's temp file, the im-channel quarantine, a remote-access
  // staging file. Same bytes, different file — the identity check cannot see
  // them, so the folder and the name family have to.
  const copies = [
    path.join(agent, 'auth.json.6f1c2a4e-0000-4000-8000-000000000000.tmp'),
    path.join(agent, 'models.desktop.json.corrupt-2026-05-01T00-00-00-000Z'),
    path.join(userData, 'im-channels.json.corrupt-2026-05-01T00-00-00-000Z'),
    path.join(userData, 'remote-access.json.9a8b7c6d-0000-4000-8000-000000000000.tmp')
  ]
  for (const copy of copies) {
    writeFileSync(copy, '{"token":"secret-copy"}\n', 'utf8')
    assert.equal(await readFileForViewer(context, copy), null, `${path.basename(copy)} is a copy of a store`)
  }

  // The rule is the folder and the family, not the bytes of a name: a file
  // beside the stores with an ordinary name still reads ...
  const note = path.join(agent, 'notes.json')
  writeFileSync(note, '{"note":"readable"}\n', 'utf8')
  const content = await readFileForViewer(context, note)
  assert.ok(content)
  assert.equal(content.content, '{"note":"readable"}\n')

  // ... and a copy-named file in a project that is not a store folder is an
  // ordinary project file.
  const projectCopy = path.join(project, 'auth.json.backup')
  writeFileSync(projectCopy, '{"note":"not the agent store"}\n', 'utf8')
  const ordinary = await readFileForViewer(context, projectCopy)
  assert.ok(ordinary)
  assert.equal(ordinary.content, '{"note":"not the agent store"}\n')

  // A project rooted at the agent folder reaches the copy through the
  // workspace gate, which must refuse it there too.
  assert.equal(await readFileForViewer(viewerContext(agent), copies[0]), null)
})

test('a relative agent directory is matched where Pi resolves it', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-agent-relative-'))
  const nested = path.join(project, 'nested', 'agent')
  mkdirSync(nested, { recursive: true })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = path.join('nested', 'agent')
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(project, { recursive: true, force: true })
  })
  writeFileSync(path.join(nested, 'auth.json'), '{"token":"needle-secret"}\n', 'utf8')
  writeFileSync(path.join(nested, 'models.json.0123abcd.tmp'), '{"token":"needle-secret"}\n', 'utf8')
  writeFileSync(path.join(nested, 'notes.txt'), 'a note about needle-secret\n', 'utf8')
  invalidateFileSearchWalk()
  const invoke = registerTestIpc({
    supervisor: {},
    settings: {
      get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: project }] })
    },
    getWindow: () => null,
    terminals: {}
  })

  // Pi joins the relative value onto the conversation's folder, which is this
  // project. The store sits under that suffix wherever the folder is.
  assert.equal(await readFileForViewer(viewerContext(project), path.join(nested, 'auth.json')), null)
  assert.equal(await readFileForViewer(viewerContext(project), path.join(nested, 'models.json.0123abcd.tmp')), null)
  const result = await invoke('fs:searchText', { sender: {} }, 'needle-secret')
  assert.deepEqual(result.hits.map((hit: { path: string }) => path.basename(hit.path)), ['notes.txt'])
})

test('the Project dialog cannot register the app data folder through settings:patch', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const userData = mkdtempSync(path.join(temp, 'pi-desktop-reserved-'))
  const project = mkdtempSync(path.join(temp, 'pi-desktop-reserved-project-'))
  t.mock.method(app, 'getPath', () => userData)
  t.after(() => {
    rmSync(userData, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })
  let current: { activeWorkspaceId: string | null; workspaces: Array<Record<string, unknown>> } = {
    activeWorkspaceId: null,
    workspaces: []
  }
  const settings = {
    get: () => current,
    patch: (patch: { workspaces?: unknown; activeWorkspaceId?: unknown }) => {
      current = { ...current, ...patch }
      return current
    },
    waitForLock: async () => {}
  }
  const invoke = registerTestIpc({ supervisor: {}, settings, getWindow: () => null, terminals: {} })

  // The dialog writes the complete list through settings:patch, so the
  // reserved-root rule must hold there as well as in workspaces:add.
  await assert.rejects(
    invoke('settings:patch', {}, { workspaces: [{ id: 'app', path: userData, name: 'app' }] }),
    /This app folder cannot be opened as a project/
  )
  await assert.rejects(
    invoke('settings:patch', {}, { workspaces: [{ id: 'root', path: path.parse(userData).root, name: 'root' }] }),
    /A filesystem root cannot be opened as a project/
  )
  await assert.rejects(invoke('workspaces:add', {}, userData), /This app folder cannot be opened as a project/)

  // An ordinary new project is still saved.
  const saved = await invoke('settings:patch', {}, { workspaces: [{ id: 'ok', path: project, name: 'ok' }] })
  assert.equal(saved.workspaces[0].path, project)

  // A whole-list save that only bumps lastOpenedAt is not re-gated: a profile
  // that already holds a reserved claim must still be able to save anything
  // else, or renaming an unrelated project would fail forever.
  current.workspaces = [
    { id: 'legacy', path: userData, name: 'legacy', lastOpenedAt: 1 },
    { id: 'ok', path: project, name: 'ok', lastOpenedAt: 1 }
  ]
  const answer = await invoke('settings:patch', {}, {
    workspaces: current.workspaces.map((workspace) => ({ ...workspace, lastOpenedAt: 2 }))
  })
  assert.equal(answer.workspaces.length, 2)
})

test('listProjectImages takes the walk the file menu already made', async () => {
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'pi-desktop-images-walk-'))
  try {
    mkdirSync(path.join(dir, 'pictures', 'deep'), { recursive: true })
    writeFileSync(path.join(dir, 'pictures', 'one.png'), 'png')
    writeFileSync(path.join(dir, 'pictures', 'deep', 'two.jpg'), 'jpg')
    writeFileSync(path.join(dir, 'notes.md'), '# notes\n')
    invalidateFileSearchWalk()

    // The `@` menu walks the project; the picture page then lists it from that list
    // instead of reading the directories again.
    const listed = await searchWorkspaceFiles(dir, '')
    assert.ok(listed.entries.length >= 3, 'the name walk listed the project')
    const before = getFileSearchStats()
    const images = await listProjectImages(dir)
    const after = getFileSearchStats()
    assert.equal(after.walks - before.walks, 0, 'the picture listing walked the project again')
    assert.deepEqual(
      images.entries.map((entry) => path.basename(entry.path)).sort(),
      ['one.png', 'two.jpg']
    )
    assert.equal(images.truncated, false)

    // Forgetting the list (a project switch) makes it walk, as it always did.
    invalidateFileSearchWalk()
    const beforeAlone = getFileSearchStats()
    const again = await listProjectImages(dir)
    const afterAlone = getFileSearchStats()
    assert.equal(afterAlone.walks - beforeAlone.walks, 1, 'a forgotten list did not walk')
    assert.equal(again.entries.length, 2)
  } finally {
    invalidateFileSearchWalk()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fs:openWithDefaultApp keeps the viewer gate and the system allow-list', async () => {
  const temp = realpathSync(os.tmpdir())
  const project = mkdtempSync(path.join(temp, 'pi-desktop-open-default-'))
  const outside = mkdtempSync(path.join(temp, 'pi-desktop-open-default-outside-'))
  const originalOpenPath = shell.openPath
  const opened: string[] = []
  try {
    const markdown = path.join(project, 'notes.md')
    const script = path.join(project, 'build.bat')
    const external = path.join(outside, 'notes.md')
    writeFileSync(markdown, '# Notes\n', 'utf8')
    writeFileSync(script, 'echo hello\n', 'utf8')
    writeFileSync(external, '# Outside\n', 'utf8')
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }

    const invoke = registerTestIpc({
      supervisor: {},
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: project }] })
      },
      getWindow: () => null,
      terminals: {}
    })

    // A document inside the project reaches the system's own handler.
    assert.equal(await invoke('fs:openWithDefaultApp', {}, markdown), '')
    assert.deepEqual(opened, [markdown])

    // A script is a text file the viewer can read, but the OS association
    // would run it rather than open it, so the fallback refuses it and names
    // the door that can open it.
    assert.equal(
      await invoke('fs:openWithDefaultApp', {}, script),
      'This file type opens in an editor. Choose one in Settings.'
    )
    assert.deepEqual(opened, [markdown])

    // A file the reader opened by its own path (outside every project) takes
    // the external door and the same allow-list.
    assert.equal(await invoke('fs:openWithDefaultApp', {}, external), '')
    assert.deepEqual(opened, [markdown, external])

    // The refusals are the read gate's own readings, so the page can say why.
    assert.equal(
      await invoke('fs:openWithDefaultApp', {}, path.join(project, 'gone.md')),
      'This file no longer exists.'
    )
    assert.equal(await invoke('fs:openWithDefaultApp', {}, project), 'This is a folder, not a file.')
    assert.equal(await invoke('fs:openWithDefaultApp', {}, 42), 'Invalid path.')
    assert.deepEqual(opened, [markdown, external], 'a refused path reached the OS')
  } finally {
    shell.openPath = originalOpenPath
    rmSync(project, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('createDeniedExternalChecker snapshots secret identities once and runs zero per-file stats', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const agent = mkdtempSync(path.join(temp, 'pi-desktop-checker-agent-'))
  const userData = mkdtempSync(path.join(temp, 'pi-desktop-checker-userdata-'))
  const project = mkdtempSync(path.join(temp, 'pi-desktop-checker-project-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousUserData = process.env.PI_DESKTOP_USER_DATA
  process.env.PI_CODING_AGENT_DIR = agent
  process.env.PI_DESKTOP_USER_DATA = userData
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (previousUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA
    else process.env.PI_DESKTOP_USER_DATA = previousUserData
    rmSync(agent, { recursive: true, force: true })
    rmSync(userData, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })

  const authFile = path.join(agent, 'auth.json')
  const tempCopy = path.join(agent, 'auth.json.deadbeef.tmp')
  const appSecret = path.join(userData, 'im-channels.json')
  const ordinaryFile = path.join(project, 'notes.txt')
  const projectCopy = path.join(project, 'auth.json.backup')
  writeFileSync(authFile, '{"secret":true}\n', 'utf8')
  writeFileSync(tempCopy, '{"secret":true}\n', 'utf8')
  writeFileSync(appSecret, '{"token":"x"}\n', 'utf8')
  writeFileSync(ordinaryFile, 'hello\n', 'utf8')
  writeFileSync(projectCopy, 'not a secret store\n', 'utf8')

  const authStats = await fsPromises.stat(authFile, { bigint: true })
  const appStats = await fsPromises.stat(appSecret, { bigint: true })
  const ordinaryStats = await fsPromises.stat(ordinaryFile, { bigint: true })
  const tempCopyStats = await fsPromises.stat(tempCopy, { bigint: true })

  const originalStat = fsPromises.stat
  let statCalls = 0
  const tracked = t.mock.method(fsPromises, 'stat', (async (...args: Parameters<typeof fsPromises.stat>) => {
    statCalls += 1
    return originalStat(...args)
  }) as typeof fsPromises.stat)
  syncBuiltinESMExports()
  try {
    const checker = await createDeniedExternalChecker([appSecret])
    const statsAtInit = statCalls
    assert.ok(statsAtInit > 0, 'checker initialization stats secret candidates once')

    // Per-file checks must do zero filesystem stat calls.
    assert.equal(checker.isDenied(authFile, authStats), true)
    assert.equal(checker.isDenied(path.join(project, 'hardlink-alias.txt'), authStats), true)
    assert.equal(checker.isDenied(appSecret, appStats), true)
    assert.equal(checker.isDenied(tempCopy, tempCopyStats), true)
    assert.equal(checker.isDenied(authFile), true, 'path check works without stats')
    assert.equal(checker.isDenied(ordinaryFile, ordinaryStats), false)
    assert.equal(checker.isDenied(projectCopy, ordinaryStats), false)
    assert.equal(statCalls, statsAtInit, 'isDenied must not perform per-file stat calls')
  } finally {
    tracked.mock.restore()
    syncBuiltinESMExports()
  }
})

test('isDeniedStorePath and openExternalFile block .tmp/.corrupt credential copies behind symlinked store directories', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const base = mkdtempSync(path.join(temp, 'pi-desktop-denied-link-'))
  const realAgent = path.join(base, 'real-agent')
  const linkAgent = path.join(base, 'link-agent')
  const realUserData = path.join(base, 'real-userdata')
  const linkUserData = path.join(base, 'link-userdata')
  mkdirSync(realAgent, { recursive: true })
  mkdirSync(realUserData, { recursive: true })
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousUserData = process.env.PI_DESKTOP_USER_DATA
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (previousUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA
    else process.env.PI_DESKTOP_USER_DATA = previousUserData
    rmSync(base, { recursive: true, force: true })
  })

  try {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(realAgent, linkAgent, linkType)
    symlinkSync(realUserData, linkUserData, linkType)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
      t.skip(`directory links unavailable (${code})`)
      return
    }
    throw error
  }

  process.env.PI_CODING_AGENT_DIR = linkAgent
  process.env.PI_DESKTOP_USER_DATA = linkUserData

  const authTmp = path.join(realAgent, 'auth.json.deadbeef.tmp')
  const channelsCorrupt = path.join(realUserData, 'im-channels.json.corrupt-1700000000')
  const remoteTmp = path.join(realUserData, 'remote-access.json.1234.tmp')
  const harmless = path.join(realAgent, 'notes.txt')
  writeFileSync(authTmp, '{"secret":true}\n', 'utf8')
  writeFileSync(channelsCorrupt, '{"token":"secret"}\n', 'utf8')
  writeFileSync(remoteTmp, '{"pair":"secret"}\n', 'utf8')
  writeFileSync(harmless, 'safe\n', 'utf8')

  const extraDenied = [path.join(linkUserData, 'im-channels.json')]
  assert.equal(isDeniedStorePath(authTmp), true)
  assert.equal(isDeniedStorePath(channelsCorrupt, extraDenied), true)
  assert.equal(isDeniedStorePath(remoteTmp, extraDenied), true)
  assert.equal(isDeniedStorePath(harmless), false)

  const tmpStats = await fsPromises.stat(authTmp, { bigint: true })
  const corruptStats = await fsPromises.stat(channelsCorrupt, { bigint: true })
  assert.equal(await isDeniedExternalFile(authTmp, tmpStats), true)
  assert.equal(await isDeniedExternalFile(channelsCorrupt, corruptStats, extraDenied), true)

  assert.equal(await openExternalFile(authTmp), null)
  assert.equal(await openExternalFile(path.join(linkAgent, 'auth.json.deadbeef.tmp')), null)
  assert.equal(await openExternalFile(channelsCorrupt, extraDenied), null)
  assert.equal(await openExternalFile(remoteTmp, extraDenied), null)

  const safeOpened = await openExternalFile(harmless, extraDenied)
  assert.ok(safeOpened)
  await safeOpened.handle.close()
})

test('shell:openInExplorer accepts secondary workspace.folders and dev:traceMark returns null when trace is off', async () => {
  const temp = realpathSync(os.tmpdir())
  const base = mkdtempSync(path.join(temp, 'pi-desktop-explorer-folders-'))
  const primary = path.join(base, 'primary')
  const secondary = path.join(base, 'secondary')
  const nested = path.join(secondary, 'sub')
  const outside = path.join(base, 'outside')
  mkdirSync(primary, { recursive: true })
  mkdirSync(nested, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const originalOpenPath = shell.openPath
  const previousTrace = process.env.PI_DESKTOP_IPC_TRACE
  delete process.env.PI_DESKTOP_IPC_TRACE
  const opened: string[] = []
  try {
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }
    const invoke = registerTestIpc({
      supervisor: {},
      settings: {
        get: () => ({
          activeWorkspaceId: 'multi',
          workspaces: [{ id: 'multi', path: primary, folders: [secondary] }]
        })
      },
      getWindow: () => null,
      terminals: {}
    })

    assert.equal(await invoke('shell:openInExplorer', {}, primary), '')
    assert.equal(await invoke('shell:openInExplorer', {}, secondary), '')
    assert.equal(
      await invoke('shell:openInExplorer', {}, nested),
      'Path is not a registered project folder.'
    )
    assert.equal(
      await invoke('shell:openInExplorer', {}, outside),
      'Path is not a registered project folder.'
    )
    assert.deepEqual(opened, [primary, secondary])

    // dev:traceMark answers null instead of rejecting when PI_DESKTOP_IPC_TRACE is off.
    assert.equal(await invoke('dev:traceMark', {}), null)
  } finally {
    shell.openPath = originalOpenPath
    if (previousTrace === undefined) delete process.env.PI_DESKTOP_IPC_TRACE
    else process.env.PI_DESKTOP_IPC_TRACE = previousTrace
    rmSync(base, { recursive: true, force: true })
  }
})
