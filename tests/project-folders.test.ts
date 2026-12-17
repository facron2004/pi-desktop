import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  addProjectFolder,
  promoteProjectFolder,
  removeProjectFolder
} from '../src/renderer/src/lib/project-folders'
import { initialProjectFolders } from '../src/renderer/src/components/EditProjectDialog'

const root = path.resolve(process.cwd())
const dialog = readFileSync(
  path.join(root, 'src/renderer/src/components/EditProjectDialog.tsx'),
  'utf8'
)

test('a folder added after the primary one is appended, not made primary', () => {
  const primary = addProjectFolder([], 'E:\\Work\\Amazon')
  assert.deepEqual(primary, ['E:\\Work\\Amazon'])

  const withSecond = addProjectFolder(primary!, 'E:\\Work\\Amazon\\docs')
  assert.deepEqual(withSecond, ['E:\\Work\\Amazon', 'E:\\Work\\Amazon\\docs'])
  assert.equal(withSecond?.[0], 'E:\\Work\\Amazon', 'the main folder must stay first')
})

test('a folder already in the project is refused, whatever its spelling', () => {
  const folders = ['E:\\Work\\Amazon']
  assert.equal(addProjectFolder(folders, 'e:/work/amazon/'), null)
  assert.equal(addProjectFolder(folders, 'E:\\Work\\Amazon'), null)
  assert.deepEqual(folders, ['E:\\Work\\Amazon'], 'a refused folder must not mutate the list')
})

test('removing the primary folder promotes the next row', () => {
  assert.deepEqual(
    removeProjectFolder(['E:\\Work\\Amazon', 'E:\\Work\\Shared'], 'e:/work/amazon'),
    ['E:\\Work\\Shared']
  )
  assert.deepEqual(
    removeProjectFolder(['E:\\Work\\Amazon', 'E:\\Work\\Shared'], 'E:\\Work\\Other'),
    ['E:\\Work\\Amazon', 'E:\\Work\\Shared'],
    'removing a folder that is not there changes nothing'
  )
})

test('promoting a folder moves it to the front and keeps the rest in order', () => {
  assert.deepEqual(
    promoteProjectFolder(['E:\\Work\\Amazon', 'E:\\Work\\Shared', 'E:\\Work\\Docs'], 'e:/work/docs'),
    ['E:\\Work\\Docs', 'E:\\Work\\Amazon', 'E:\\Work\\Shared']
  )
  assert.deepEqual(
    promoteProjectFolder(['E:\\Work\\Amazon'], 'E:\\Work\\Other'),
    ['E:\\Work\\Amazon'],
    'an unknown folder cannot become primary'
  )
})

test('the save refuses any folder another project already claims, primary or secondary', () => {
  // A folder belongs to one project. The main process resolves a folder that
  // two projects name to its primary owner, so the form refuses to create the
  // second claim in the first place — for every folder in the form, not only
  // the primary row: a secondary claim on another project's primary folder
  // would never be reached by trust or session resolution.
  const save = dialog.slice(dialog.indexOf('const folderCollision'))
  assert.ok(save.length > 0, 'the folder-claim check moved; update this test')
  assert.match(save, /\[w\.path, \.\.\.\(w\.folders \?\? \[\]\)\]\.some\(/)
  assert.match(save, /folders\.some\(\(folder\) => samePath\(claim, folder\)\)/)
  assert.match(save, /setError\('Another project already uses this folder\.'\)/)
})

test('the edit form opens with the primary folder, not only the extra ones', () => {
  // Settings keep the primary folder in `path` and only the extra folders in
  // `folders` (the main process normalizes the list on every read and write),
  // so seeding the form from `project.folders` alone left the primary out: its
  // first secondary row wore the Primary chip and a Save rewrote `path` to it.
  assert.deepEqual(
    initialProjectFolders({ path: 'C:/work', folders: ['C:/work/docs'] }),
    ['C:/work', 'C:/work/docs'],
    'the primary folder is missing from the form'
  )
  // `collectProjects` hands a project with no extra folders `[path]`, and a
  // settings file written before the normalization repeated the primary.
  assert.deepEqual(initialProjectFolders({ path: 'C:/work', folders: ['C:/work'] }), ['C:/work'])
  assert.deepEqual(initialProjectFolders({ path: 'C:/work' }), ['C:/work'])
  assert.deepEqual(initialProjectFolders(null), [])
  // One folder is one row, whatever its spelling; the primary stays first.
  assert.deepEqual(
    initialProjectFolders({
      path: 'C:/work',
      folders: ['c:/work/', 'C:/work/docs', 'C:\\work\\docs']
    }),
    ['C:/work', 'C:/work/docs']
  )
  // The form's state is the helper's answer, so the rows above are the rows it
  // saves.
  assert.match(
    dialog,
    /useState<string\[\]>\(\(\) => initialProjectFolders\(project\)\)/,
    'the folder state is seeded by something other than initialProjectFolders'
  )
})

test('the add-folder row lives in the list and is rendered in every state', () => {
  const list = dialog.slice(dialog.indexOf('className="project-edit__folder-list"'))
  assert.ok(list.length > 0, 'the folder list moved; update this test')
  assert.match(list, /folders\.map/, 'the folder rows are not drawn in the list')
  assert.match(
    list,
    /className="project-edit__add-row"/,
    'the add-folder row is missing from the list'
  )
  // The first folder used to replace the whole empty state with a list that
  // had no add control, so the action disappeared exactly when a second
  // folder was needed.
  assert.doesNotMatch(dialog, /project-edit__empty/, 'the old empty state is back')
  assert.doesNotMatch(dialog, /folders\.length === 0 \?/, 'the add control is conditional again')
})
