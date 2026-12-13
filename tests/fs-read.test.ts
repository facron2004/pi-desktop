import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { languageForFilePath } from '../src/shared/file-languages'
import { decodeBoundedTextBuffer } from '../src/main/text-decode'
import {
  MAX_FILE_BYTES,
  listProjectImages,
  openExternalFile,
  openWorkspaceFile,
  readBoundedHandle,
  readBoundedFile,
  readFileForViewer,
  readImageDataUrl,
  resolveWorkspacePath
} from '../src/main/ipc'
import type { IpcContext } from '../src/main/ipc'
import { getFileSearchStats, invalidateFileSearchWalk, searchWorkspaceFiles } from '../src/main/file-search'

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

test('readFileForViewer keeps a hard-linked workspace file refused', async (t) => {
  const temp = realpathSync(os.tmpdir())
  const parent = mkdtempSync(path.join(temp, 'pi-desktop-viewer-hardlink-'))
  const project = path.join(parent, 'project')
  mkdirSync(project)
  const outside = path.join(parent, 'private.mjs')
  const alias = path.join(project, 'alias.mjs')
  writeFileSync(outside, 'export const privateFile = true\n')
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
    const context = {
      settings: {
        get: () => ({
          activeWorkspaceId: 'project',
          workspaces: [{ id: 'project', path: project }]
        })
      }
    } as unknown as IpcContext

    // The path is inside the project, so the gate's refusal stands: the
    // outside-file door is for files that belong to no project. Naming the
    // real file, which belongs to none, reads it.
    assert.equal(await readFileForViewer(context, alias), null)
    const direct = await readFileForViewer(context, outside)
    assert.ok(direct)
    assert.equal(direct.content, 'export const privateFile = true\n')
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
