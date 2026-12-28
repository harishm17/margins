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
  const oneLine = String.raw`If $a \neq b$ then $\nu = c/\lambda$, $\nabla f$, $a\\n^2$, $2\nu$ and $$\nu = 3$$; print with ${'`'}"a\n"${'`'}.`
  assert.equal(cleanNotes(oneLine), oneLine)
  // Outside maths, and at the edges of a $$ block, it is a line break whatever letters follow: these lost their equation or
  // showed "\n" when the letters alone decided.
  for (const [written, shown] of [
    [
      String.raw`First $x \neq y$.\n\nNext line.\n- item\n${'```'}python\ni = 0\nprint(i)\n${'```'}`,
      'First $x \\neq y$.\n\nNext line.\n- item\n```python\ni = 0\nprint(i)\n```',
    ],
    [String.raw`Substitute:\n$$\nu = x^2 + 1\n$$\nThen integrate.`, 'Substitute:\n$$\nu = x^2 + 1\n$$\nThen integrate.'],
    [String.raw`$$\ne^{i\pi} + 1 \neq 1\n$$`, '$$\ne^{i\\pi} + 1 \\neq 1\n$$'],
    [String.raw`$$\ni = \frac{V}{R}\n$$`, '$$\ni = \\frac{V}{R}\n$$'],
    [String.raw`$$\n\nu = 3\n$$`, '$$\n\\nu = 3\n$$'],
    // Rows written one per line: the \n after \\ or \begin{...} is a line end. These showed ν, ≠ and ∋ for u, e and i.
    [
      String.raw`Substitute:\n$$\n\begin{aligned}\nu &= x^2 + 1 \\\ndu &= 2x\,dx\n\end{aligned}\n$$\nThen integrate.`,
      'Substitute:\n$$\n\\begin{aligned}\nu &= x^2 + 1 \\\\\ndu &= 2x\\,dx\n\\end{aligned}\n$$\nThen integrate.',
    ],
    [String.raw`$$\na &= b \\\ne &= 2.718 \\[4pt]\ni &= \sqrt{-1}\n$$`, '$$\na &= b \\\\\ne &= 2.718 \\\\[4pt]\ni &= \\sqrt{-1}\n$$'],
    [
      String.raw`$$f = \begin{cases}\ne^x & x \neq 0 \\\n\nu & x = 0\n\end{cases}$$`,
      '$$f = \\begin{cases}\ne^x & x \\neq 0 \\\\\n\\nu & x = 0\n\\end{cases}$$',
    ],
    // The first \n of a block that closes on its own line, whatever word follows: the formula was drawn empty.
    [String.raw`$$\nmid = 1\n$$ and $$\nabla f = 0$$`, '$$\nmid = 1\n$$ and $$\\nabla f = 0$$'],
    // Only the inner environment is written one row per line.
    [
      String.raw`$$\begin{aligned}a &= 1 \\\nu &= \begin{pmatrix}1 \\\n2\end{pmatrix}\end{aligned}$$`,
      '$$\\begin{aligned}a &= 1 \\\\\\nu &= \\begin{pmatrix}1 \\\\\n2\\end{pmatrix}\\end{aligned}$$',
    ],
    [String.raw`$$\nA = \begin{pmatrix}\nu & 1 \\\nu & 0\end{pmatrix}\n$$`, '$$\nA = \\begin{pmatrix}\\nu & 1 \\\\\\nu & 0\\end{pmatrix}\n$$'],
    [
      String.raw`$$\n\begin{array}{c|c}\nu & v \\ \ne & f \\\n\hline\ni & 1\n\end{array}\n$$`,
      '$$\n\\begin{array}{c|c}\nu & v \\\\ \ne & f \\\\\n\\hline\ni & 1\n\\end{array}\n$$',
    ],
    // Only a single letter can start a row there: "abla" cannot, and the first row may stand on the line of its \begin.
    [
      String.raw`$$\n\begin{aligned} \nabla \cdot E &= 0 \\\n\nabla \cdot B &= 0 \\ \nabla g &= 1\n\end{aligned}\n$$`,
      '$$\n\\begin{aligned} \\nabla \\cdot E &= 0 \\\\\n\\nabla \\cdot B &= 0 \\\\ \\nabla g &= 1\n\\end{aligned}\n$$',
    ],
    [
      String.raw`$$\begin{cases}\neg p & x<0 \\\nabla f & x>0 \\*\ne & x=0\n\end{cases}$$ and $\begin{cases} \nu & x<0 \\\n1 & x>0\end{cases}$`,
      '$$\\begin{cases}\\neg p & x<0 \\\\\\nabla f & x>0 \\\\*\ne & x=0\n\\end{cases}$$ and $\\begin{cases} \\nu & x<0 \\\\\n1 & x>0\\end{cases}$',
    ],
    // Not written by line: no line of its own for the closing $$, two rows on a line, or maths in a sentence.
    [String.raw`$$\nu = 3 \\\n x = 1$$`, '$$\\nu = 3 \\\\\n x = 1$$'],
    [String.raw`$$\n\mu = 2 \\ \nu = 3\n$$`, '$$\n\\mu = 2 \\\\ \\nu = 3\n$$'],
    [String.raw`Here $\nu = 1\n$ and ${'``'}\n${'`'}a${'``'}.`, 'Here $\\nu = 1\n$ and ``\\n`a``.'],
    // An escaped backslash before "n" is no line break: code lost its "\\n" to one.
    [
      String.raw`Write \\n for a new line:\n${'```'}python\nprint("c\\n")\n${'```'}\nDone.`,
      'Write \\\\n for a new line:\n```python\nprint("c\\\\n")\n```\nDone.',
    ],
    [String.raw`${'````'}md\n${'```'}\n$x\neq y$\n${'```'}\n$x\neq y$\n${'````'}\n$x \neq y$`, '````md\n```\n$x\neq y$\n```\n$x\neq y$\n````\n$x \\neq y$'],
    [String.raw`$x \neq y$\n~~~\n$x\neq y$`, '$x \\neq y$\n~~~\n$x\neq y$'],
    [String.raw`Type ${'\\`'} first.\nThen ${'`'}x${'`'}.`, 'Type \\` first.\nThen `x`.'],
    [String.raw`The table is full.\ni.e. no slot is free.`, 'The table is full.\ni.e. no slot is free.'],
    [String.raw`Cases:\ni) empty\nii) full`, 'Cases:\ni) empty\nii) full'],
    [String.raw`- more memory\nless time`, '- more memory\nless time'],
    [String.raw`One costs $5.\nu is $3.\n\nHere $x$ is set.\nu is not $y$.`, 'One costs $5.\nu is $3.\n\nHere $x$ is set.\nu is not $y$.'],
  ]) {
    assert.equal(cleanNotes(written), shown)
  }
})

test('promotes the lesson labels and leaves check blocks alone', () => {
  const out = cleanNotes("What you'll learn\n- sort things\n\nThe idea\nCompare and swap.\n\nCheck yourself\n```check\nQ: Why?\nA: Because.\n```")
  assert.ok(out.includes("## What you'll learn"))
  assert.ok(out.includes('## The idea'))
  assert.ok(out.includes('## Check yourself'))
  assert.ok(out.includes('```check\nQ: Why?\nA: Because.\n```'))
  const code = '````text\n```\nSummary\n\n\n```\nIf you want, I can\n````'
  assert.equal(cleanNotes(`${code}\nSummary`), `${code}\n## Summary`)
  // The block of a list item is moved into it, so what follows is not read as code.
  assert.equal(cleanNotes('1. ```python\nprint(1)\n```\n\n\n\nSummary'), '1. ```python\n   print(1)\n   ```\n\n## Summary')
})
