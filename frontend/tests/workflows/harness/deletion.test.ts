import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { INSTRUCTIONS, filesLeft, pageImagePath, pathsNaming, timesSaid } from './deletion'

describe('how many times a dialog gives its instruction (U4, SW15)', () => {
  const account = 'Delete your account? This permanently deletes a@b.c. Enter DELETE to confirm. Confirmation Enter DELETE to confirm Delete account Enter DELETE to confirm.'

  // The two dialogs as they read today, every piece of text with a space between (allText): description, field, buttons,
  // and the confirm button's reason, read out only while it is off.
  const course = 'Delete this course? Everything in A course goes with it. Course name A course Copy name Type the name exactly to confirm Cancel Delete course Type the name exactly to confirm.'
  const cases: [what: string, text: string, pattern: RegExp, times: number][] = [
    ['the account dialog, every layer', account, INSTRUCTIONS.enterDelete, 3],
    ['said once', 'Delete your account? Enter DELETE to confirm. Confirmation Delete account', INSTRUCTIONS.enterDelete, 1],
    ['the verb in small letters', 'Delete account. enter DELETE here.', INSTRUCTIONS.enterDelete, 1],
    ['the word in small letters is not the instruction', 'Delete account. Type delete here.', INSTRUCTIONS.enterDelete, 0],
    ['the course dialog', course, INSTRUCTIONS.typeTheName, 2],
  ]
  it('counts the instruction in each dialog', () => {
    for (const [what, text, pattern, times] of cases) assert.equal(timesSaid(text, pattern), times, what)
  })
})

describe('the files a deletion leaves', () => {
  it('is nothing when the folder is gone', () => {
    assert.deepEqual(filesLeft(path.join(tmpdir(), 'wf-deletion-never-made')), [])
  })

  it('lists every file under the folder, nested ones too, relative to it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wf-deletion-'))
    mkdirSync(path.join(dir, 'materials', 'm1', 'pages'), { recursive: true })
    writeFileSync(path.join(dir, 'materials', 'm1', 'notes.pdf'), 'x')
    writeFileSync(path.join(dir, 'materials', 'm1', 'pages', '0001.webp'), 'x')
    assert.deepEqual(filesLeft(dir).sort(), ['materials/m1/notes.pdf', 'materials/m1/pages/0001.webp'])
  })

  it('names the files whose path holds one of the ids', () => {
    assert.deepEqual(pathsNaming(['u1/c1/materials/m1/a.pdf', 'u1/c2/materials/m2/b.pdf'], ['m1', 'zz']), ['u1/c1/materials/m1/a.pdf'])
  })
})

describe('where a page image is stored (B8)', () => {
  it('is under the file’s own folder, in pages/, numbered to four places', () => {
    assert.equal(pageImagePath('/up', 'u1', 'c1', 'm1', 3), path.join('/up', 'u1', 'c1', 'materials', 'm1', 'pages', '0003.webp'))
  })
})
