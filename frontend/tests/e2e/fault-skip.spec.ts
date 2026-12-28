import { expect, test } from './helpers/page-loads'

test('runs', () => expect(1).toBe(1))
test.skip('a tagged test that is skipped', { tag: '@fault' }, () => {})
test('skips itself while running', () => {
  test.skip(true, 'its file is missing')
})
