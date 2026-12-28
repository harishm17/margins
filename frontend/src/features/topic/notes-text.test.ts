import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanNotes, readMinutes } from './notes-text'

test('removes inline citation tags', () => {
  assert.equal(
    cleanNotes('## A\n\nBFS uses a queue [Citation: week2.pdf, p. 4]. Done.'),
    '## A\n\nBFS uses a queue. Done.'
  )
})

test('removes "If you want, I can" lines and the list under them', () => {
  const out = cleanNotes('## A\n\nText.\n\nIf you want, I can:\n- make a quiz\n- write more\n\n## B\n\nMore.')
  assert.ok(!/if you want/i.test(out))
  assert.ok(!out.includes('make a quiz'))
  assert.ok(out.includes('## B'))
})

test('one-line notes keep LaTeX that starts with n: \\neq and \\nu were cut into a line break (found 2026-12-28)', () => {
  const oneLine = String.raw`If $a \neq b$ then $\nu = c/\lambda$, $\nabla f$, $a\\n^2$ and \nexists; print with ${'`'}"a\n"${'`'}.`
  assert.equal(cleanNotes(oneLine), oneLine)
  assert.equal(
    cleanNotes(String.raw`First $x \neq y$.\n\nNext line.\n- item\n${'```'}python\ni = 0\nprint(i)\n${'```'}`),
    'First $x \\neq y$.\n\nNext line.\n- item\n```python\ni = 0\nprint(i)\n```'
  )
})

test('promotes the lesson labels and leaves check blocks alone', () => {
  const out = cleanNotes("What you'll learn\n- sort things\n\nThe idea\nCompare and swap.\n\nCheck yourself\n```check\nQ: Why?\nA: Because.\n```")
  assert.ok(out.includes("## What you'll learn"))
  assert.ok(out.includes('## The idea'))
  assert.ok(out.includes('## Check yourself'))
  assert.ok(out.includes('```check\nQ: Why?\nA: Because.\n```'))
})
