import * as React from 'react'
import { MathText } from '@/components/ui/math-text'
import { MATH_SPAN } from '@/lib/voice/speakable'

/**
 * Text the student typed, with only its maths typeset ("$x^2$" as a formula). Everything else stays exactly as typed: no
 * emphasis, links or lists are read into it, so "2*3*4" and "a_b" print as written. Model text uses `MathText`, which
 * reads the whole string as markdown.
 */
export function TypedText({ children }: { children: string }) {
  const parts: React.ReactNode[] = []
  let last = 0
  for (const match of children.matchAll(MATH_SPAN)) {
    const at = match.index ?? 0
    if (at > last) parts.push(children.slice(last, at))
    parts.push(<MathText key={at}>{match[0]}</MathText>)
    last = at + match[0].length
  }
  if (parts.length === 0) return <>{children}</>
  if (last < children.length) parts.push(children.slice(last))
  return <>{parts}</>
}
