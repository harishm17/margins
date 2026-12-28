import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { filesLeft, pageImagePath, pathsNaming } from './deletion'

describe('the files a deletion leaves', () => {
  it('is nothing when the folder is gone', () => {
    assert.deepEqual(filesLeft(path.join(tmpdir(), 'wf-deletion-never-made')), [])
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
