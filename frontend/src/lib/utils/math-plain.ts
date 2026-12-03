import { MATH_SPAN } from '@/lib/voice/speakable'

/**
 * Maths as a student would type it into a plain box: "$\Theta(n^2 \log n)$" becomes "Θ(n^2 log n)".
 * Used where text written for display (a quiz question, an option) is put into a field the student reads and edits,
 * such as the Ask box after "Explain this mistake". Only text inside maths markers is changed; the rest is untouched.
 * It reads common notation and drops what it does not know to the bare command name, so it never prints a backslash.
 */

const SYMBOLS: Record<string, string> = {
  cdot: '·', times: '×', ast: '*', div: '÷', pm: '±', mp: '∓', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '~', propto: '∝', to: '→', rightarrow: '→', longrightarrow: '→', Rightarrow: '⇒',
  leftarrow: '←', leftrightarrow: '↔', Leftrightarrow: '⇔', infty: '∞', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
  cup: '∪', cap: '∩', forall: '∀', exists: '∃', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇',
  ldots: '...', dots: '...', cdots: '...', circ: '°', degree: '°', neg: '¬', land: '∧', lor: '∨', prime: "'", ell: 'ℓ',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  vartheta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
}

/** Commands that only set the type: the words inside the braces stay. */
const WRAPPERS = ['text', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mathbb', 'mathcal', 'mathsf', 'boldsymbol', 'operatorname', 'mbox', 'overline', 'bar', 'hat', 'vec', 'tilde', 'underline']

/** Spacing and sizing commands that print nothing. */
const SILENT = /\\(?:left|right|bigg?|Bigg?|displaystyle|limits|quad|qquad)(?![A-Za-z])|\\[,;:! ]/g

function plainMath(source: string): string {
  let text = source.replace(SILENT, ' ')
  // Innermost groups first, so nested fractions and roots resolve from the inside out.
  const wrapper = new RegExp(`\\\\(?:${WRAPPERS.join('|')})\\{([^{}]*)\\}`, 'g')
  for (let pass = 0; pass < 8; pass += 1) {
    const before = text
    text = text
      .replace(wrapper, '$1')
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_all, top: string, bottom: string) => `${group(top)}/${group(bottom)}`)
      .replace(/\\sqrt\s*\[([^\]]*)\]\s*\{([^{}]*)\}/g, (_all, index: string, body: string) => `${index}√(${body})`)
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_all, body: string) => `√(${body})`)
      .replace(/\^\{([^{}]*)\}/g, (_all, body: string) => `^${group(body)}`)
      .replace(/_\{([^{}]*)\}/g, (_all, body: string) => `_${group(body)}`)
    if (text === before) break
  }
  return text
    .replace(/\\([{}%$&#_])/g, '$1')
    .replace(/\\([A-Za-z]+)/g, (_all, name: string) => SYMBOLS[name] ?? name)
    .replace(/\\\\/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:)])/g, '$1')
    .trim()
}

/** A fraction part or exponent keeps its brackets only when it is more than one thing. */
const group = (part: string) => (/^[\w.]+$/.test(part.trim()) ? part.trim() : `(${part.trim()})`)

/** The text with every maths span (`$..$`, `$$..$$`, `\(..\)`, `\[..\]`) written as plain characters. */
export function mathToPlain(text: string): string {
  return text.replace(MATH_SPAN, (span) => {
    const inner = span.startsWith('$$') || span.startsWith('\\(') || span.startsWith('\\[') ? span.slice(2, -2) : span.slice(1, -1)
    return plainMath(inner)
  })
}
