import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { sanitizeUrl } from '../src/main/mcp'
import { readCommitDetail, readCommitFileDiff, stopGitHelpers } from '../src/main/git'
import { MAX_FILE_BYTES, registerIpc } from '../src/main/ipc'
import { encodeWorkspaceDir } from '../src/main/sessions'
import { resetTextSearchCache } from '../src/main/text-search'
import {
  clearEditorLaunchCacheForTests,
  editorLaunchSpec,
  getEditorLaunchStats,
  spawnEditor,
  windowsEditorLaunchSpec
} from '../src/main/editor-launch'
import {
  configureNativeIconsCache,
  flushNativeIconsCacheForTests,
  getNativeIconsStats,
  nativeAppIcons,
  resetNativeIconsCacheForTests
} from '../src/main/native-icons'
import { MAX_IMAGE_DATA_BYTES, type TextSearchHit } from '../src/shared/types'
import { app, dialog, ipcMain, shell } from 'electron'

// ---------------------------------------------------------------------------
// 1. Adversarial Tests on MCP `sanitizeUrl`
// ---------------------------------------------------------------------------

test('sanitizeUrl masks Basic Auth credentials with standard and special characters', () => {
  // @ character in password
  const atInPass = 'http://user:p@ss:word@host'
  const sanitizedAt = sanitizeUrl(atInPass)
  assert.equal(sanitizedAt, 'http://user:***@host/')

  // percent-encoded # in password
  const pctHash = 'http://admin:123%23xyz@host:8080/sse'
  const sanitizedPct = sanitizeUrl(pctHash)
  assert.equal(sanitizedPct, 'http://admin:***@host:8080/sse')

  // non-numeric password with # triggers catch block fallback
  const nonNumericHash = 'http://admin:pass#123@host/sse'
  const sanitizedNonNumeric = sanitizeUrl(nonNumericHash)
  assert.equal(sanitizedNonNumeric, 'http://admin:***@host/sse')
})

test('sanitizeUrl handles query strings with multiple sensitive tokens', () => {
  const multiParamUrl =
    'https://api.example.com/stream?token=secret1&apiKey=key123&regularParam=ok&access_token=tok456&auth=auth789&secret=sec999'
  const sanitized = sanitizeUrl(multiParamUrl)
  assert.ok(sanitized)
  const parsed = new URL(sanitized)
  assert.equal(parsed.searchParams.get('token'), '***')
  assert.equal(parsed.searchParams.get('apiKey'), '***')
  assert.equal(parsed.searchParams.get('regularParam'), 'ok')
  assert.equal(parsed.searchParams.get('access_token'), '***')
  assert.equal(parsed.searchParams.get('auth'), '***')
  assert.equal(parsed.searchParams.get('secret'), '***')
})

test('sanitizeUrl leaves URLs with no credentials or sensitive tokens untouched', () => {
  const cleanUrls = [
    'https://mcp.github.com/events?scope=all',
    'http://localhost:3000/sse',
    'http://127.0.0.1:8080/api/v1',
    'https://example.com/path/to/resource'
  ]
  for (const url of cleanUrls) {
    assert.equal(sanitizeUrl(url), url)
  }
})

test('sanitizeUrl does not crash or throw on malformed or adversarial URLs', () => {
  const malformedInputs = [
    undefined,
    '',
    '   ',
    '://broken',
    'http://',
    'http://[',
    'http://example.com:999999',
    '\x00\x01\x02',
    'javascript:alert(1)',
    'data:text/plain;base64,SGVsbG8=',
    'http://foo.bar?token=',
    'http://user:pass@',
    'http://@host',
    'http://:pass@host',
    'http://:::@host',
    'http://%zz@host',
    'http://\\/\\/evil.com'
  ]
  for (const input of malformedInputs) {
    assert.doesNotThrow(() => {
      sanitizeUrl(input)
    })
  }
})

test('sanitizeUrl masks Basic Auth credentials when password begins with digits and contains unencoded #', () => {
  const target = 'http://admin:123#xyz@host:8080/sse'
  const sanitized = sanitizeUrl(target)
  assert.equal(sanitized, 'http://admin:***@host:8080/sse')
  assert.ok(!sanitized?.includes('123#xyz'), 'Password 123#xyz must be masked')

  // When given without scheme:
  const noScheme = 'admin:123#xyz@host:8080/sse'
  const sanitizedNoScheme = sanitizeUrl(noScheme)
  assert.equal(sanitizedNoScheme, 'admin:***@host:8080/sse')
  assert.ok(!sanitizedNoScheme?.includes('123#xyz'), 'Password 123#xyz must be masked')
})

// ---------------------------------------------------------------------------
// 2. Adversarial Tests on Git Non-ASCII Filenames (-c core.quotepath=false)
// ---------------------------------------------------------------------------

test('readCommitDetail and readCommitFileDiff correctly parse UTF-8 filenames with non-ASCII and spaces', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'git-utf8-adversarial-'))
  try {
    execFileSync('git', ['init'], { cwd: tempDir })
    execFileSync('git', ['config', 'user.name', 'Adversarial Tester'], { cwd: tempDir })
    execFileSync('git', ['config', 'user.email', 'challenger@example.com'], { cwd: tempDir })
    // Default core.quotepath is true in git repositories
    try {
      execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: tempDir })
    } catch {
      /* ignore */
    }

    // Create files with UTF-8 characters: Chinese, spaces, French accents, German umlauts
    const fileChinese = '测试文档-初稿.md'
    const fileSpaces = 'project specs 2026.txt'
    const fileFrench = 'café résumé.md'
    const fileGerman = 'münchen-notiz.txt'

    writeFileSync(path.join(tempDir, fileChinese), '第一行：中文内容\n第二行：测试\n', 'utf8')
    writeFileSync(path.join(tempDir, fileSpaces), 'Specification line 1\nLine 2\n', 'utf8')
    writeFileSync(path.join(tempDir, fileFrench), 'CV de développeur\nExpérience\n', 'utf8')
    writeFileSync(path.join(tempDir, fileGerman), 'Notizen aus München\n', 'utf8')

    execFileSync('git', ['add', '.'], { cwd: tempDir })
    execFileSync('git', ['commit', '-m', 'Add UTF-8 files'], { cwd: tempDir })
    const commit1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf8' }).trim()

    // Inspect commit 1 with readCommitDetail
    const detail1 = await readCommitDetail(tempDir, commit1)
    assert.ok(detail1)
    assert.equal(detail1.files.length, 4)

    // With -c core.quotepath=false, every path must match the raw UTF-8 string and status must be 'A'
    const paths = detail1.files.map((f) => f.path).sort()
    assert.deepEqual(paths, [fileFrench, fileGerman, fileSpaces, fileChinese].sort())

    for (const f of detail1.files) {
      assert.equal(f.status, 'A', `Expected file ${f.path} status to be 'A' instead of falling back to 'M'`)
      assert.equal(f.binary, false)
    }

    // Now test a rename and modification involving UTF-8
    const renamedFrench = 'café résumé (final) 2026.md'
    execFileSync('git', ['mv', fileFrench, renamedFrench], { cwd: tempDir })
    writeFileSync(path.join(tempDir, fileChinese), '第一行：中文内容（已修改）\n第二行：测试新增行\n', 'utf8')
    execFileSync('git', ['commit', '-am', 'Rename and update UTF-8 files'], { cwd: tempDir })
    const commit2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf8' }).trim()

    const detail2 = await readCommitDetail(tempDir, commit2)
    assert.ok(detail2)

    const renameEntry = detail2.files.find((f) => f.path === renamedFrench)
    assert.ok(renameEntry, 'Renamed UTF-8 file must be present')
    assert.equal(renameEntry.status, 'R')
    assert.equal(renameEntry.oldPath, fileFrench)

    const modEntry = detail2.files.find((f) => f.path === fileChinese)
    assert.ok(modEntry, 'Modified UTF-8 file must be present')
    assert.equal(modEntry.status, 'M')

    // Test readCommitFileDiff with UTF-8 filename
    const diff = await readCommitFileDiff(tempDir, commit2, renamedFrench)
    assert.ok(diff)
    assert.equal(diff.path, renamedFrench)
    assert.equal(diff.oldText.includes('CV de développeur'), true)
    assert.equal(diff.newText.includes('CV de développeur'), true)
  } finally {
    try {
      // The warm `cat-file` child holds this repository until it is stopped.
      await stopGitHelpers()
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

// ---------------------------------------------------------------------------
// 3. Adversarial Tests on `fs:saveImage` Magic Bytes
// ---------------------------------------------------------------------------

test('fs:saveImage correctly decodes data URLs and raw base64, verifying magic bytes', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'save-image-test-'))
  try {
    // Register IPC handlers

    const anyIpc = ipcMain as any
    anyIpc._reset()

    const mockContext = {
      supervisor: {} as any,
      settings: { get: () => ({}) } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    }
    registerIpc(mockContext)

    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const jpegBase64 =
      '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='

    const pngMagic = '89504e470d0a1a0a'
    const jpegMagic = 'ffd8ff'

    // Test 1: data:image/png;base64,...
    const targetFile1 = path.join(tempDir, 'test-1.png')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: targetFile1 })
    const res1 = await anyIpc._invoke('fs:saveImage', {}, `data:image/png;base64,${pngBase64}`, 'image/png')
    assert.equal(res1, targetFile1)
    const bytes1 = readFileSync(targetFile1)
    assert.equal(bytes1.subarray(0, 8).toString('hex'), pngMagic, 'PNG from data URL must have valid magic bytes')

    // Test 2: data:image/jpeg;base64,...
    const targetFile2 = path.join(tempDir, 'test-2.jpg')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: targetFile2 })
    const res2 = await anyIpc._invoke('fs:saveImage', {}, `data:image/jpeg;base64,${jpegBase64}`, 'image/jpeg')
    assert.equal(res2, targetFile2)
    const bytes2 = readFileSync(targetFile2)
    assert.equal(bytes2.subarray(0, 3).toString('hex'), jpegMagic, 'JPEG from data URL must have valid magic bytes')

    // Test 3: raw base64 PNG without prefix
    const targetFile3 = path.join(tempDir, 'test-3.png')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: targetFile3 })
    const res3 = await anyIpc._invoke('fs:saveImage', {}, pngBase64, 'image/png')
    assert.equal(res3, targetFile3)
    const bytes3 = readFileSync(targetFile3)
    assert.equal(bytes3.subarray(0, 8).toString('hex'), pngMagic, 'PNG from raw base64 must have valid magic bytes')

    // Test 4: raw base64 JPEG without prefix
    const targetFile4 = path.join(tempDir, 'test-4.jpg')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: targetFile4 })
    const res4 = await anyIpc._invoke('fs:saveImage', {}, jpegBase64, 'image/jpeg')
    assert.equal(res4, targetFile4)
    const bytes4 = readFileSync(targetFile4)
    assert.equal(bytes4.subarray(0, 3).toString('hex'), jpegMagic, 'JPEG from raw base64 must have valid magic bytes')

    // Test 5: canceled dialog returns null
    dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined })
    const res5 = await anyIpc._invoke('fs:saveImage', {}, pngBase64, 'image/png')
    assert.equal(res5, null)

    // Test 6: throwing dialog (window destroyed) returns null without crashing
    dialog.showSaveDialog = async () => {
      throw new Error('Object has been destroyed')
    }
    const res6 = await anyIpc._invoke('fs:saveImage', {}, pngBase64, 'image/png')
    assert.equal(res6, null)
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

test('Windows editor wrapper paths remain separate arguments without shell expansion', () => {
  if (process.platform !== 'win32') return
  const tempDir = mkdtempSync(path.join(tmpdir(), 'editor-launch-test-'))
  try {
    const binDir = path.join(tempDir, 'bin')
    const resourcesDir = path.join(tempDir, 'resources', 'app', 'out')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(resourcesDir, { recursive: true })
    const wrapper = path.join(binDir, 'code.cmd')
    const executable = path.join(tempDir, 'Code.exe')
    const cli = path.join(resourcesDir, 'cli.js')
    const target = 'C:\\workspace\\report & calc.exe; $(bad).html'
    writeFileSync(executable, '')
    writeFileSync(cli, '')
    writeFileSync(wrapper, '"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\n')

    const spec = windowsEditorLaunchSpec(wrapper, target)
    assert.ok(spec)
    assert.equal(spec.executable, executable)
    assert.deepEqual(spec.args, [cli, target])
    assert.equal(spec.env?.ELECTRON_RUN_AS_NODE, '1')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('the VS Code setting resolves the standard code launcher', async () => {
  const target = 'C:\\workspace\\report.html'
  if (process.platform !== 'win32') {
    assert.equal((await editorLaunchSpec('vscode', target))?.executable, 'code')
    return
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), 'vscode-setting-launch-test-'))
  const originalPath = process.env.PATH
  try {
    const binDir = path.join(tempDir, 'bin')
    const resourcesDir = path.join(tempDir, 'resources', 'app', 'out')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(resourcesDir, { recursive: true })
    const wrapper = path.join(binDir, 'code.cmd')
    const executable = path.join(tempDir, 'Code.exe')
    const cli = path.join(resourcesDir, 'cli.js')
    writeFileSync(executable, '')
    writeFileSync(cli, '')
    writeFileSync(wrapper, '"%~dp0..\\Code.exe" "%~dp0..\\resources\\app\\out\\cli.js" %*\r\n')
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`

    const spec = await editorLaunchSpec('vscode', target)
    assert.ok(spec)
    assert.equal(spec.executable, executable)
    assert.deepEqual(spec.args, [cli, target])
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('installed Windows editor wrappers resolve to their real executable and CLI script', async () => {
  if (process.platform !== 'win32') return
  for (const opener of ['code', 'cursor', 'windsurf']) {
    try {
      execFileSync('where.exe', [opener], { stdio: 'ignore', windowsHide: true })
    } catch {
      continue
    }
    const target = 'C:\\workspace\\report & notes.html'
    const spec = await editorLaunchSpec(opener, target)
    assert.ok(spec, `${opener} is installed but its launcher could not be resolved`)
    assert.equal(spec.args.at(-1), target)
    assert.ok(existsSync(spec.executable))
    if (spec.env?.ELECTRON_RUN_AS_NODE === '1') {
      assert.ok(spec.args[0] && existsSync(spec.args[0]), `${opener} CLI script must exist`)
    }
  }
})

test('editor launch passes shell metacharacters as one literal path argument', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'editor-launch-args-test-'))
  const capture = path.join(tempDir, 'args.json')
  const injected = path.join(tempDir, 'injected.txt')
  const script = path.join(tempDir, 'capture.cjs')
  const target = `report & echo injected > "${injected}" ; $(echo injected)`
  try {
    writeFileSync(
      script,
      "require('node:fs').writeFileSync(process.env.PI_DESKTOP_CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)))\n"
    )
    assert.equal(
      await spawnEditor({
        executable: process.execPath,
        args: [script, target],
        env: { ...process.env, PI_DESKTOP_CAPTURE_ARGS: capture }
      }),
      true
    )
    // The capture file is visible as soon as the child opens it, a moment
    // before its contents are written; a parse that fails is a read too early,
    // not a wrong answer.
    let captured: unknown
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      try {
        captured = JSON.parse(readFileSync(capture, 'utf8'))
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert.deepEqual(captured, [target])
    assert.equal(existsSync(injected), false)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('editorLaunchSpec caches resolved Windows wrappers, invalidates on edit/PATH change, and refuses CWD entries', async () => {
  if (process.platform !== 'win32') return
  const tempDir = mkdtempSync(path.join(tmpdir(), 'editor-launch-cache-test-'))
  try {
    clearEditorLaunchCacheForTests()
    const binA = path.join(tempDir, 'bin-a')
    const binB = path.join(tempDir, 'bin-b')
    const resA = path.join(tempDir, 'res-a')
    const resB = path.join(tempDir, 'res-b')
    mkdirSync(binA, { recursive: true })
    mkdirSync(binB, { recursive: true })
    mkdirSync(resA, { recursive: true })
    mkdirSync(resB, { recursive: true })

    const exeA = path.join(tempDir, 'CodeA.exe')
    const cliA = path.join(resA, 'cli.js')
    const wrapperA = path.join(binA, 'fakeedit.cmd')
    const exeB = path.join(tempDir, 'CodeB.exe')
    const cliB = path.join(resB, 'cli.js')
    const wrapperB = path.join(binB, 'fakeedit.cmd')
    writeFileSync(exeA, 'a')
    writeFileSync(cliA, 'a')
    writeFileSync(wrapperA, '"%~dp0..\\CodeA.exe" "%~dp0..\\res-a\\cli.js" %*\r\n')
    writeFileSync(exeB, 'b')
    writeFileSync(cliB, 'b')
    writeFileSync(wrapperB, '"%~dp0..\\CodeB.exe" "%~dp0..\\res-b\\cli.js" %*\r\n')

    // Relative '.' and drive-root-relative '\bin' PATH entries must be ignored
    // so neither CWD nor CWD's drive can shadow a real editor binary.
    const driveRel = binB.replace(/^[a-zA-Z]:/, '')
    const envA: NodeJS.ProcessEnv = { ...process.env, PATH: `.;${driveRel};${binA}`, PATHEXT: '.EXE;.CMD;.BAT' }
    const spec1 = await editorLaunchSpec('fakeedit', 'C:\\work\\one.ts', { env: envA })
    assert.ok(spec1)
    assert.equal(spec1.executable, exeA)
    assert.deepEqual(spec1.args, [cliA, 'C:\\work\\one.ts'])
    assert.equal(getEditorLaunchStats().pathScans, 1)
    assert.equal(getEditorLaunchStats().cacheHits, 0)

    // Repeat call with a different target hits the stat-validated cache (0 PATH scans).
    const spec2 = await editorLaunchSpec('fakeedit', 'C:\\work\\two.ts', { env: envA })
    assert.ok(spec2)
    assert.equal(spec2.executable, exeA)
    assert.deepEqual(spec2.args, [cliA, 'C:\\work\\two.ts'])
    assert.equal(getEditorLaunchStats().pathScans, 1)
    assert.equal(getEditorLaunchStats().cacheHits, 1)

    // Editing the wrapper file changes size/mtime and invalidates the cache immediately.
    writeFileSync(wrapperA, '"%~dp0..\\CodeB.exe" "%~dp0..\\res-b\\cli.js" %* rem updated\r\n')
    const spec3 = await editorLaunchSpec('fakeedit', 'C:\\work\\three.ts', { env: envA })
    assert.ok(spec3)
    assert.equal(spec3.executable, exeB)
    assert.equal(getEditorLaunchStats().pathScans, 2)

    // Deleting the target executable while leaving the wrapper intact invalidates the cache.
    rmSync(exeB)
    const afterExeDelete = await editorLaunchSpec('fakeedit', 'C:\\work\\dead.ts', { env: envA })
    assert.equal(afterExeDelete, null, 'stale wrapper pointing to a deleted executable must not hit cache')
    assert.equal(getEditorLaunchStats().pathScans, 3)
    writeFileSync(exeB, 'b')

    // Mutating PATH switches the cache key cleanly.
    const envB: NodeJS.ProcessEnv = { ...process.env, PATH: binB, PATHEXT: '.EXE;.CMD;.BAT' }
    const spec4 = await editorLaunchSpec('fakeedit', 'C:\\work\\four.ts', { env: envB })
    assert.ok(spec4)
    assert.equal(spec4.executable, exeB)

    // Custom runWhere test seam is still respected and bypasses direct PATH cache.
    let mockCalls = 0
    const mocked = await editorLaunchSpec('fakeedit', 'C:\\work\\five.ts', {
      env: envA,
      runWhere: async () => {
        mockCalls += 1
        return `${wrapperB}\r\n`
      }
    })
    assert.equal(mockCalls, 1)
    assert.equal(mocked?.executable, exeB)
  } finally {
    clearEditorLaunchCacheForTests()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('nativeAppIcons persists resolved entries to disk and reuses them across restarts', async () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'native-icons-cache-test-'))
  const anyApp = app as unknown as {
    getFileIcon?: (file: string, options?: { size?: string }) => Promise<{ isEmpty: () => boolean; toDataURL: () => string }>
  }
  const originalGetFileIcon = anyApp.getFileIcon
  let iconExtractions = 0
  anyApp.getFileIcon = async (file: string) => {
    iconExtractions += 1
    return { isEmpty: () => false, toDataURL: () => `data:image/png;base64,${Buffer.from(file).toString('base64')}` }
  }
  try {
    configureNativeIconsCache(cacheDir)
    resetNativeIconsCacheForTests()

    const first = await nativeAppIcons()
    await flushNativeIconsCacheForTests()
    const afterFirst = getNativeIconsStats()
    const coldExtractions = iconExtractions
    assert.ok(afterFirst.iconLoads > 0, 'cold run should load icons')
    assert.ok(Object.keys(first).length > 0, 'cold run should resolve at least one icon')

    // Simulate a fresh launch: drop in-memory cache while preserving disk cache.
    resetNativeIconsCacheForTests()
    const second = await nativeAppIcons()
    const afterSecond = getNativeIconsStats()
    assert.deepEqual(second, first)
    assert.ok(afterSecond.diskHits > 0, 'warm restart should reuse persisted icons')
    assert.equal(afterSecond.pathScans, 0, 'warm restart under unchanged PATH should not rescan PATH')
    assert.equal(iconExtractions, coldExtractions, 'warm restart should not call app.getFileIcon again')

    // An expired persisted negative entry (older than 24h) must re-check instead of staying stuck forever.
    const cacheFile = path.join(cacheDir, 'native-icons-cache.json')
    const persisted = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      version: number
      entries: Record<string, Record<string, unknown>>
    }
    const pathKey = `${process.env.PATH ?? process.env.Path ?? ''}\0${process.env.PATHEXT ?? ''}`
    persisted.entries.windsurf = {
      file: null,
      pathKey,
      cachedAt: Date.now() - 25 * 60 * 60 * 1000
    }
    writeFileSync(cacheFile, JSON.stringify(persisted), 'utf8')
    resetNativeIconsCacheForTests()
    await nativeAppIcons()
    assert.ok(
      getNativeIconsStats().iconLoads >= 1,
      'expired negative cache entry must re-probe instead of staying negatively cached indefinitely'
    )
  } finally {
    if (originalGetFileIcon === undefined) delete anyApp.getFileIcon
    else anyApp.getFileIcon = originalGetFileIcon
    configureNativeIconsCache(undefined)
    resetNativeIconsCacheForTests()
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('image save IPC rejects payloads above the shared size limit before decoding or writing', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'save-image-limit-test-'))
  const originalShowSaveDialog = dialog.showSaveDialog
  try {

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const oversizedBase64 = 'A'.repeat(Math.ceil(MAX_IMAGE_DATA_BYTES / 3) * 4 + 4)
    let dialogCalls = 0
    dialog.showSaveDialog = async () => {
      dialogCalls += 1
      return { canceled: true, filePath: undefined }
    }

    assert.equal(await anyIpc._invoke('fs:saveImage', {}, oversizedBase64, 'image/png'), null)
    assert.equal(await anyIpc._invoke('fs:savePastedImage', {}, oversizedBase64, 'image/png', tempDir), null)
    assert.equal(dialogCalls, 0, 'oversized exports must be rejected before opening the save dialog')
    assert.deepEqual(readdirSync(tempDir), [], 'oversized pasted images must not be written')
  } finally {
    dialog.showSaveDialog = originalShowSaveDialog
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('pasting an image does not recreate a workspace that disappeared', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'pasted-image-missing-workspace-'))
  const deletedWorkspace = path.join(parent, 'deleted-project', 'nested')
  try {

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: deletedWorkspace }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const result = await anyIpc._invoke('fs:savePastedImage', {}, 'AA==', 'image/png', deletedWorkspace)
    assert.equal(result, null)
    assert.equal(existsSync(deletedWorkspace), false)
    assert.deepEqual(readdirSync(parent), [])
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('a newer project search and a cleared text search cancel previous walks', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'search-cancellation-'))
  try {
    writeFileSync(path.join(tempDir, 'match-file.txt'), 'needle text', 'utf8')


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const event = { sender: {} }
    const oldPathSearch = anyIpc._invoke('fs:search', event, 'match-file')
    assert.deepEqual(await anyIpc._invoke('fs:search', event, '', 0), { entries: [], truncated: false })
    assert.deepEqual(await oldPathSearch, { entries: [], truncated: false })
    assert.equal((await anyIpc._invoke('fs:search', event, 'match-file')).entries.length, 1)

    const oldTextSearch = anyIpc._invoke('fs:searchText', event, 'needle')
    assert.deepEqual(await anyIpc._invoke('fs:searchText', event, ''), { hits: [], truncated: false })
    assert.deepEqual(await oldTextSearch, { hits: [], truncated: false })
    assert.equal((await anyIpc._invoke('fs:searchText', event, 'needle')).hits.length, 1)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('parallel directory walks share the remaining text search allowance', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'search-shared-budget-'))
  try {
    for (let dir = 0; dir < 8; dir++) {
      const folder = path.join(root, String(dir))
      mkdirSync(folder)
      for (let i = 0; i < 12; i++) writeFileSync(path.join(folder, i + '.txt'), 'hit\nhit\nhit\n')
    }
    const ipc = ipcMain as any
    ipc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: root }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })
    const sample = await open(path.join(root, '0', '0.txt'), 'r')
    const prototype = Object.getPrototypeOf(sample)
    await sample.close()
    for (const limit of [1, 23, 37]) {
      // This test is about the *budget*: each `limit` is a cold query, so no
      // file may be answered from the text a previous limit already read.
      resetTextSearchCache()
      const stat = t.mock.method(prototype, 'stat')
      const result = await ipc._invoke('fs:searchText', { sender: {} }, 'hit', limit)
      assert.equal(result.hits.length, limit)
      assert.equal(result.truncated, true)
      assert.equal(stat.mock.callCount(), 2 * Math.ceil(limit / 3))
      stat.mock.restore()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace text search preserves line and preview offsets across sparse and expanded case folds', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'search-sparse-lines-'))
  try {
    writeFileSync(path.join(root, 'plain.txt'), 'ordinary line\r\n'.repeat(12000) +
      '  🐈 NeEdLe needle\r\n\r\n  next needle\r\nneedle\r\nneedle')
    writeFileSync(path.join(root, 'unicode.txt'), 'İstanbul\r\n  İzmir NEEDLE\r\n' +
      'unmatched\r\n'.repeat(12000) + 'İİ🐈 needle\r\n' + 'x'.repeat(100000) + 'İneedle')
    const ipc = ipcMain as any
    ipc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: root }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })
    const event = { sender: {} }
    const sample = await open(path.join(root, 'plain.txt'), 'r')
    const prototype = Object.getPrototypeOf(sample)
    await sample.close()
    const stat = t.mock.method(prototype, 'stat')
    const result = await ipc._invoke('fs:searchText', event, 'Needle')
    assert.equal(stat.mock.callCount(), 4, 'each file needs only the opening and post-read handle checks')
    stat.mock.restore()
    assert.deepEqual(
      result.hits.map((hit: TextSearchHit) =>
        [hit.line, hit.column, hit.preview.slice(hit.matchStart, hit.matchStart + hit.matchLength)]),
      [[12001, 6, 'NeEdLe'], [12003, 8, 'needle'], [12004, 1, 'needle'], [2, 9, 'NEEDLE'],
        [12003, 6, 'needle'], [12004, 100002, 'needle']]
    )
    assert.deepEqual((await ipc._invoke('fs:searchText', event, 'needle\r\nneedle')).hits, [])

    // Repeat the same cached search, closing the window at the final check
    // after the batch has collected hits. No partial results should escape.
    let checks = 0
    const probe = { sender: { isDestroyed: () => { checks += 1; return false } } }
    assert.equal((await ipc._invoke('fs:searchText', probe, 'needle')).hits.length, 6)
    const closing = { sender: { isDestroyed: () => --checks <= 0 } }
    assert.deepEqual(await ipc._invoke('fs:searchText', closing, 'needle'), { hits: [], truncated: false })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('project file and text searches stop when their renderer is destroyed', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'destroyed-window-search-'))
  const sessionRoot = path.join(tempDir, 'sessions')
  try {
    writeFileSync(path.join(tempDir, 'match-file.txt'), 'needle text', 'utf8')
    const sessionDir = path.join(sessionRoot, 'workspace')
    mkdirSync(sessionDir, { recursive: true })
    // The header cwd is synthetic on purpose: the library (and the search over
    // it) leaves a conversation recorded under the OS temp folder out, and the
    // search below must still answer for this one. The scratch file beside it
    // pins the other half — its text is a hit the sidebar must not be handed.
    writeFileSync(path.join(sessionDir, 'session.jsonl'), [
      JSON.stringify({ type: 'session', version: 3, id: 'session-1', cwd: 'C:/destroyed-window-search' }),
      JSON.stringify({
        type: 'message',
        id: 'message-1',
        message: { role: 'user', content: [{ type: 'text', text: 'needle in a session' }] }
      })
    ].join('\n') + '\n', 'utf8')
    const scratchDir = path.join(sessionRoot, 'scratch')
    mkdirSync(scratchDir, { recursive: true })
    writeFileSync(path.join(scratchDir, 'session.jsonl'), [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'session-2',
        cwd: path.join(tempDir, 'pi-runtime-fixture')
      }),
      JSON.stringify({
        type: 'message',
        id: 'message-2',
        message: { role: 'user', content: [{ type: 'text', text: 'needle in a fixture' }] }
      })
    ].join('\n') + '\n', 'utf8')


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })
    const event = { sender: { isDestroyed: () => true } }

    const previousSessionRoot = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot
    try {
      const liveSessionHits = await anyIpc._invoke(
        'sessions:search',
        { sender: { isDestroyed: () => false } },
        'needle'
      )
      assert.equal(liveSessionHits.length, 1, 'the fixture should be searchable while its renderer is alive')
      assert.deepEqual(await anyIpc._invoke('sessions:search', event, 'needle'), [])
    } finally {
      if (previousSessionRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionRoot
    }

    assert.deepEqual(await anyIpc._invoke('fs:search', event, 'match-file'), { entries: [], truncated: false })
    assert.deepEqual(await anyIpc._invoke('fs:searchText', event, 'needle'), { hits: [], truncated: false })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('cancelling one project file search does not cancel another UI scope', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'scoped-search-cancellation-'))
  try {
    writeFileSync(path.join(tempDir, 'tree-match.txt'), 'tree result', 'utf8')
    writeFileSync(path.join(tempDir, 'composer-match.txt'), 'composer result', 'utf8')


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const event = { sender: {} }
    const treeSearch = anyIpc._invoke('fs:search', event, 'tree-match', undefined, 'file-tree')
    const composerSearch = anyIpc._invoke('fs:search', event, 'composer-match', 12, 'composer-mention')
    const cancelTreeSearch = anyIpc._invoke('fs:search', event, '', 0, 'file-tree')
    const [tree, composer] = await Promise.all([treeSearch, composerSearch, cancelTreeSearch])

    assert.deepEqual(tree.entries, [])
    assert.equal(composer.entries.length, 1)
    assert.equal(composer.entries[0].name, 'composer-match.txt')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('workspace directory listings cap rendered entries and report truncation', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'directory-list-limit-'))
  try {
    for (let index = 0; index < 1_001; index += 1) {
      mkdirSync(path.join(tempDir, `directory-${String(index).padStart(4, '0')}`))
    }


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const result = await anyIpc._invoke('fs:list', { sender: {} }, tempDir)
    assert.equal(result.entries.length, 1_000)
    assert.equal(result.truncated, true)
    assert.equal(result.entries[0].name, 'directory-0000')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('workspace text search keeps its byte cap and returns normal file matches', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'text-search-bounded-read-'))
  const normalFile = path.join(tempDir, 'normal.txt')
  const oversizedFile = path.join(tempDir, 'oversized.txt')
  try {
    writeFileSync(normalFile, 'needle in a readable file\n', 'utf8')
    writeFileSync(oversizedFile, 'needle must be skipped\n', 'utf8')
    truncateSync(oversizedFile, MAX_FILE_BYTES + 1)


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const result = await anyIpc._invoke('fs:searchText', { sender: {} }, 'needle')
    assert.deepEqual(result.hits.map((hit: { path: string }) => hit.path), [normalFile])
    assert.match(result.hits[0].preview, /needle/)
    assert.equal(result.truncated, true, 'skipping a file over the per-file cap must mark the results incomplete')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('workspace text search handles a half-million-line file without losing its line number', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'text-search-many-lines-'))
  const file = path.join(tempDir, 'many-lines.txt')
  const emptyLines = 500_000
  try {
    writeFileSync(file, '\n'.repeat(emptyLines) + 'needle at end\n', 'utf8')


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const result = await anyIpc._invoke('fs:searchText', { sender: {} }, 'needle')
    assert.equal(result.hits.length, 1)
    assert.equal(result.hits[0].line, emptyLines + 1)
    assert.equal(result.hits[0].preview, 'needle at end')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('project searches continue past incomplete and over-deep subdirectories', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'workspace-search-continues-'))
  const firstDirectory = path.join(tempDir, 'first')
  const secondDirectory = path.join(tempDir, 'second')
  mkdirSync(firstDirectory)
  mkdirSync(secondDirectory)
  try {
    const orderedDirectories = readdirSync(tempDir)
    const incompleteDirectory = path.join(tempDir, orderedDirectories[0]!)
    const searchableDirectory = path.join(tempDir, orderedDirectories[1]!)
    const oversizedFile = path.join(incompleteDirectory, 'oversized.txt')
    const targetFile = path.join(searchableDirectory, 'find-target.ts')
    writeFileSync(oversizedFile, 'x', 'utf8')
    truncateSync(oversizedFile, MAX_FILE_BYTES + 1)
    writeFileSync(targetFile, 'needle is in a later sibling\n', 'utf8')

    let deepDirectory = incompleteDirectory
    for (let index = 0; index < 12; index += 1) {
      deepDirectory = path.join(deepDirectory, 'level-' + String(index).padStart(2, '0'))
      mkdirSync(deepDirectory)
    }


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: tempDir }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })
    const event = { sender: {} }

    const paths = await anyIpc._invoke('fs:search', event, 'find-target')
    assert.deepEqual(paths.entries.map((entry: { path: string }) => entry.path), [targetFile])
    assert.equal(paths.truncated, true, 'the skipped deep subtree should be reported')

    const text = await anyIpc._invoke('fs:searchText', event, 'needle')
    assert.deepEqual(text.hits.map((hit: { path: string }) => hit.path), [targetFile])
    assert.equal(text.truncated, true, 'the oversized file should be reported')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('workspace scans report an unreadable root as incomplete', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'workspace-search-unreadable-'))
  const rootFile = path.join(parent, 'not-a-directory')
  writeFileSync(rootFile, 'workspace root is not a directory', 'utf8')
  try {

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: rootFile }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const event = { sender: {} }
    const listing = await anyIpc._invoke('fs:list', event, rootFile)
    const paths = await anyIpc._invoke('fs:search', event, 'match')
    const text = await anyIpc._invoke('fs:searchText', event, 'match')
    assert.deepEqual(listing, { entries: [], truncated: true })
    assert.deepEqual(paths, { entries: [], truncated: true })
    assert.deepEqual(text, { hits: [], truncated: true })
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('full-text search marks a rejected workspace hard link as incomplete', async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), 'workspace-search-hardlink-'))
  const workspace = path.join(parent, 'workspace')
  const external = path.join(parent, 'external.txt')
  const alias = path.join(workspace, 'alias.txt')
  mkdirSync(workspace)
  writeFileSync(external, 'needle in external content', 'utf8')
  try {
    try {
      linkSync(external, alias)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EXDEV') {
        t.skip(`hard links are unavailable (${code})`)
        return
      }
      throw error
    }


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: workspace }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const result = await anyIpc._invoke('fs:searchText', { sender: {} }, 'needle')
    assert.deepEqual(result.hits, [])
    assert.equal(result.truncated, true)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('fs:reveal only opens files within the active workspace', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'reveal-workspace-path-'))
  const workspace = path.join(parent, 'workspace')
  const insideFile = path.join(workspace, 'inside.txt')
  const outsideFile = path.join(parent, 'outside.txt')
  const originalShowItemInFolder = shell.showItemInFolder
  const revealed: string[] = []
  try {
    mkdirSync(workspace, { recursive: true })
    writeFileSync(insideFile, 'inside', 'utf8')
    writeFileSync(outsideFile, 'outside', 'utf8')


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: workspace }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })
    shell.showItemInFolder = (file: string) => { revealed.push(file) }

    await anyIpc._invoke('fs:reveal', {}, insideFile)
    await anyIpc._invoke('fs:reveal', {}, outsideFile)
    await anyIpc._invoke('fs:reveal', {}, path.join(workspace, '..', 'outside.txt'))

    assert.deepEqual(revealed, [insideFile])
  } finally {
    shell.showItemInFolder = originalShowItemInFolder
    rmSync(parent, { recursive: true, force: true })
  }
})

test('shell:openPath resolves projectless exports, rejects paths outside the chat directory, and never runs an executable', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'open-projectless-export-'))
  const chats = path.join(userData, 'chats')
  const exportFile = path.join(chats, 'Pi Desktop-session.html')
  const markdownExport = path.join(chats, 'Pi Desktop-session.markdown')
  const outsideFile = path.join(userData, 'outside.html')
  // Inside the project, so containment alone would let them through.
  const programFile = path.join(chats, 'Pi Desktop-session.exe')
  const scriptFile = path.join(chats, 'Pi Desktop-session.bat')
  const shortcutFile = path.join(chats, 'Pi Desktop-session.lnk')
  const originalGetPath = app.getPath
  const originalOpenPath = shell.openPath
  const opened: string[] = []
  try {
    mkdirSync(chats, { recursive: true })
    writeFileSync(exportFile, '<html></html>', 'utf8')
    writeFileSync(markdownExport, '# Conversation', 'utf8')
    writeFileSync(outsideFile, '<html></html>', 'utf8')
    for (const file of [programFile, scriptFile, shortcutFile]) writeFileSync(file, 'not a real program', 'utf8')
    app.getPath = () => userData
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: { get: () => ({ activeWorkspaceId: null, workspaces: [] }) } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    assert.equal(await anyIpc._invoke('shell:openPath', {}, path.basename(exportFile)), '')
    assert.equal(await anyIpc._invoke('shell:openPath', {}, path.basename(markdownExport)), '')
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, outsideFile),
      'Path is not available inside the open project.'
    )
    // `shell.openPath` runs these on Windows rather than opening them, and the
    // channel exists only to open an exported conversation.
    for (const file of [programFile, scriptFile, shortcutFile]) {
      assert.equal(
        await anyIpc._invoke('shell:openPath', {}, path.basename(file)),
        'Only an exported document can be opened from here.',
        path.basename(file)
      )
    }
    // A non-string target is refused before any path is resolved.
    assert.equal(await anyIpc._invoke('shell:openPath', {}, { path: path.basename(exportFile) }), 'Invalid path.')
    assert.deepEqual(opened, [exportFile, markdownExport], 'only the two documents reach the OS')
  } finally {
    app.getPath = originalGetPath
    shell.openPath = originalOpenPath
    rmSync(userData, { recursive: true, force: true })
  }
})

test('runtime:ensure keeps blank cwd in the app-owned chats folder', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'runtime-projectless-cwd-'))
  const chats = path.join(userData, 'chats')
  const originalGetPath = app.getPath
  const ensuredOptions: Record<string, unknown>[] = []
  try {
    app.getPath = () => userData


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {
        has: () => false,
        ensure: async (options: Record<string, unknown>) => {
          ensuredOptions.push(options)
          return { ok: true }
        }
      } as any,
      // The ensure hot path reads the cached snapshot; both doors answer.
      settings: {
        get: () => ({ activeWorkspaceId: null, workspaces: [] }),
        getCached: () => ({ activeWorkspaceId: null, workspaces: [] })
      } as any,
      memory: { promptFor: () => '' } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    assert.deepEqual(
      await anyIpc._invoke('runtime:ensure', {}, { sessionKey: 'draft:projectless', cwd: '' }),
      { ok: true }
    )
    assert.equal(ensuredOptions[0]?.cwd, chats)
    assert.equal(existsSync(chats), true)
  } finally {
    app.getPath = originalGetPath
    rmSync(userData, { recursive: true, force: true })
  }
})

test('sessions:usageStats uses the configured session folder, not a renderer path', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'usage-stats-root-'))
  const configured = path.join(parent, 'configured')
  const untrusted = path.join(parent, 'untrusted')
  const configuredCwd = 'C:/usage-configured'
  const untrustedCwd = 'C:/usage-untrusted'
  mkdirSync(path.join(configured, encodeWorkspaceDir(configuredCwd)), { recursive: true })
  mkdirSync(path.join(untrusted, encodeWorkspaceDir(untrustedCwd)), { recursive: true })
  const writeSession = (folder: string, cwd: string, id: string, tokens: number, model: string) => {
    writeFileSync(path.join(folder, encodeWorkspaceDir(cwd), `${id}.jsonl`), [
      JSON.stringify({ type: 'session', version: 3, id, cwd }),
      JSON.stringify({
        type: 'message',
        id: `${id}-assistant`,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', model, usage: { input: tokens, totalTokens: tokens } }
      })
    ].join('\n') + '\n', 'utf8')
  }
  writeSession(configured, configuredCwd, 'configured', 7, 'configured/model')
  writeSession(untrusted, untrustedCwd, 'untrusted', 900, 'untrusted/model')
  try {

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: { get: () => ({ externalChatFolder: configured, workspaces: [] }) } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    const stats = await anyIpc._invoke('sessions:usageStats', {}, untrusted)
    // The renderer's argument is ignored: only the configured folder is read.
    // A whole-machine total is not comparable, so identify the folder by the
    // model each session recorded rather than by the token sum.
    assert.ok(
      stats.byModel.some((entry: { model: string }) => entry.model === 'configured/model'),
      'the configured session folder must be aggregated'
    )
    assert.ok(
      !stats.byModel.some((entry: { model: string }) => entry.model === 'untrusted/model'),
      'a renderer-supplied folder must be ignored'
    )
    assert.ok(stats.allTime.tokens.totalTokens >= 7)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('shell:openInExplorer only opens registered workspace roots', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'open-registered-workspace-'))
  const workspace = path.join(parent, 'workspace')
  const nested = path.join(workspace, 'nested')
  const outside = path.join(parent, 'outside')
  const originalOpenPath = shell.openPath
  const opened: string[] = []
  try {
    mkdirSync(nested, { recursive: true })
    mkdirSync(outside)
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {} as any,
      settings: {
        get: () => ({ activeWorkspaceId: 'project', workspaces: [{ id: 'project', path: workspace }] })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    assert.equal(await anyIpc._invoke('shell:openInExplorer', {}, workspace), '')
    assert.equal(
      await anyIpc._invoke('shell:openInExplorer', {}, nested),
      'Path is not a registered project folder.'
    )
    assert.equal(
      await anyIpc._invoke('shell:openInExplorer', {}, outside),
      'Path is not a registered project folder.'
    )
    assert.deepEqual(opened, [workspace])
  } finally {
    shell.openPath = originalOpenPath
    rmSync(parent, { recursive: true, force: true })
  }
})

test('session IPC handlers reject files outside the Pi session root', async () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'session-ipc-path-'))
  const root = path.join(parent, 'sessions')
  const workspace = path.join(root, 'workspace')
  const otherWorkspace = path.join(root, 'other-workspace')
  const sessionFile = path.join(workspace, 'valid.jsonl')
  const outsideFile = path.join(parent, 'private.jsonl')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(otherWorkspace, { recursive: true })
  const sessionText = [
    JSON.stringify({ type: 'session', version: 3, id: 'valid', cwd: workspace }),
    JSON.stringify({
      type: 'message', id: 'm1', parentId: null,
      message: { role: 'user', content: 'visible session content', timestamp: 1 }
    })
  ].join('\n') + '\n'
  writeFileSync(sessionFile, sessionText, 'utf8')
  writeFileSync(outsideFile, sessionText.replace('visible session content', 'private file content'), 'utf8')

  const originalSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR
  let renamedPath: string | undefined
  const ensuredOptions: Record<string, unknown>[] = []
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = root

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {
        rename: async (file: string) => { renamedPath = file; return true },
        withSessionFileMutation: async (_file: string, action: () => Promise<boolean>) => action(),
        ensure: async (options: Record<string, unknown>) => { ensuredOptions.push(options); return { ok: true } }
      } as any,
      settings: {
        get: () => ({
          activeWorkspaceId: 'project',
          workspaces: [
            { id: 'project', path: workspace },
            { id: 'other', path: otherWorkspace }
          ]
        }),
        // `runtime:ensure` claims a standby off the cached snapshot before it
        // touches the disk, so the fake answers both doors.
        getCached: () => ({
          activeWorkspaceId: 'project',
          workspaces: [
            { id: 'project', path: workspace },
            { id: 'other', path: otherWorkspace }
          ]
        })
      } as any,
      memory: { promptFor: () => '' } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    })

    assert.deepEqual(await anyIpc._invoke('sessions:hydrate', {}, outsideFile), { messages: [], historyTruncated: false })
    const hydrated = await anyIpc._invoke('sessions:hydrate', {}, sessionFile)
    assert.equal(hydrated.historyTruncated, false)
    assert.equal(hydrated.messages[0]?.content, 'visible session content')
    assert.equal(await anyIpc._invoke('sessions:rename', {}, outsideFile, 'private'), false)
    assert.equal(renamedPath, undefined)
    assert.equal(await anyIpc._invoke('sessions:rename', {}, sessionFile, 'renamed'), true)
    assert.equal(renamedPath, sessionFile)
    assert.equal(await anyIpc._invoke('sessions:remove', {}, outsideFile), false)
    assert.equal(existsSync(outsideFile), true)
    assert.equal(await anyIpc._invoke('sessions:remove', {}, sessionFile), true)
    assert.equal(existsSync(sessionFile), false)

    assert.equal(
      (await anyIpc._invoke('runtime:ensure', {}, {
        sessionKey: outsideFile,
        cwd: 'C:/project',
        sessionFile: outsideFile
      })).ok,
      false
    )
    assert.equal(
      (await anyIpc._invoke('runtime:start', {}, { cwd: 'C:/project', sessionFile: outsideFile })).ok,
      false
    )
    assert.equal(ensuredOptions.length, 0, 'an outside session file must never reach Pi')

    const unregistered = await anyIpc._invoke('runtime:ensure', {}, {
      sessionKey: sessionFile,
      cwd: parent,
      sessionFile
    })
    assert.deepEqual(unregistered, {
      ok: false,
      error: 'Working folder is not an available workspace.'
    })
    assert.equal(
      (await anyIpc._invoke('runtime:start', {}, { cwd: parent })).ok,
      false,
      'a new Pi process must not start in an unregistered folder'
    )
    assert.equal(ensuredOptions.length, 0)

    const mismatchedCwd = await anyIpc._invoke('runtime:ensure', {}, {
      sessionKey: sessionFile,
      cwd: otherWorkspace,
      sessionFile
    })
    assert.deepEqual(mismatchedCwd, {
      ok: false,
      error: `Conversation file is not in Pi's session store.`
    })
    assert.equal(
      (await anyIpc._invoke('runtime:start', {}, { cwd: otherWorkspace, sessionFile })).ok,
      false,
      'a saved session cannot start in a different registered workspace'
    )
    assert.equal(ensuredOptions.length, 0)

    // The remove above deleted the file, and `runtime:ensure` refuses a missing
    // session file instead of silently starting a blank chat. Put the valid
    // session back so the accepting branch is what gets exercised here.
    writeFileSync(sessionFile, sessionText, 'utf8')
    assert.equal(
      (await anyIpc._invoke('runtime:ensure', {}, {
        sessionKey: sessionFile,
        cwd: workspace,
        sessionFile
      })).ok,
      true
    )
    assert.equal(ensuredOptions.at(-1)?.sessionFile, sessionFile)
    assert.equal(ensuredOptions.at(-1)?.cwd, workspace)
  } finally {
    if (originalSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = originalSessionDir
    rmSync(parent, { recursive: true, force: true })
  }
})
