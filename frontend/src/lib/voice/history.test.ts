import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  FINISH_CUT_OFF_NOTE,
  INTERRUPTED_NOTE,
  STEPPED_HIGH,
  STEPPED_LOW,
  appendUserText,
  markInterrupted,
  parseHistory,
  toStoredHistory,
  trimHistory,
  trimHistorySteps,
  type VoiceMessage,
} from './history'

const user = (text: string): VoiceMessage => ({ role: 'user', content: text })
const say = (text: string): VoiceMessage => ({ role: 'assistant', content: [{ type: 'text', text }] })
const call = (id: string): VoiceMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'get_next_question', input: {} }] })
const result = (id: string): VoiceMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '{}' }] })

describe('parseHistory', () => {

  it('keeps valid messages and drops malformed ones', () => {
    const parsed = parseHistory([
      { role: 'user', content: 'hi' },
      { role: 'user', content: '  ' },
      { role: 'system', content: 'no' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, 5, { nope: true }] },
      { role: 'assistant', content: [] },
      'junk',
    ])
    assert.deepEqual(parsed, [user('hi'), say('ok')])
  })
})

describe('appendUserText', () => {

  it('joins the words to a trailing tool-result message so the results stay first', () => {
    const out = appendUserText([user('start'), call('t1'), result('t1')], 'again')
    assert.equal(out.length, 3)
    assert.deepEqual(out[2].content, [
      { type: 'tool_result', tool_use_id: 't1', content: '{}' },
      { type: 'text', text: 'again' },
    ])
  })
})

describe('trimHistory', () => {
  it('starts at a user message, never at an assistant message', () => {
    const messages = [user('1'), say('2'), user('3'), say('4'), user('5'), say('6')]
    assert.deepEqual(trimHistory(messages, 5), [user('3'), say('4'), user('5'), say('6')])
  })

  it('never starts at a tool result: the call it answers would be gone', () => {
    const messages = [user('1'), call('t1'), result('t1'), say('speech'), user('answer'), say('ok')]
    assert.deepEqual(trimHistory(messages, 4), [user('answer'), say('ok')])
  })

})

describe('markInterrupted', () => {
  const asked: VoiceMessage[] = [
    { role: 'user', content: 'I think it is a list' },
    { role: 'assistant', content: [{ type: 'text', text: 'Close. What does each bucket hold? And how do you find it?' }] },
  ]

  it('keeps only what the student heard, then a note that they interrupted', () => {
    const marked = markInterrupted(asked, 'Close. What does each bucket hold?')
    assert.deepEqual(marked[1], { role: 'assistant', content: [{ type: 'text', text: `Close. What does each bucket hold? ${INTERRUPTED_NOTE}` }] })
    assert.equal(JSON.stringify(marked).includes('how do you find it'), false)
    assert.equal(marked.length, 2)
  })

  it('a turn with a tool: the text before and after it become one heard text, the tool call and result stay paired', () => {
    const turn: VoiceMessage[] = [
      { role: 'user', content: 'it is a list' },
      { role: 'assistant', content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id: 't1', name: 'assess_explanation', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '{}' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'You have part of it. What about the keys?' }] },
    ]
    const marked = markInterrupted(turn, 'Let me check. You have part')
    assert.equal(marked.length, 4)
    assert.deepEqual(marked[1].content, [{ type: 'tool_use', id: 't1', name: 'assess_explanation', input: {} }])
    assert.deepEqual(marked[3].content, [{ type: 'text', text: `Let me check. You have part ${INTERRUPTED_NOTE}` }])
  })

  it('a reply cut off and finished in a second call is one reply: the heard text is not added to its first part', () => {
    const turn: VoiceMessage[] = [
      { role: 'user', content: 'it is a list' },
      { role: 'assistant', content: [{ type: 'text', text: 'Each bucket holds a li' }] },
      { role: 'user', content: FINISH_CUT_OFF_NOTE },
      { role: 'assistant', content: [{ type: 'text', text: 'st of the keys that landed there. What follows?' }] },
    ]
    assert.deepEqual(markInterrupted(turn, 'Each bucket holds a li st of the keys'), [
      turn[0],
      { role: 'assistant', content: [{ type: 'text', text: `Each bucket holds a li st of the keys ${INTERRUPTED_NOTE}` }] },
    ])
  })

})

/** n exchanges of student words and a reply: 2n messages. */
const exchanges = (n: number): VoiceMessage[] => Array.from({ length: n }, (_, i) => [user(`q${i}`), say(`a${i}`)]).flat()

describe('trimHistorySteps (M6)', () => {
  it('lets the history grow to the high mark without touching it', () => {
    const messages = exchanges(STEPPED_HIGH / 2)
    assert.equal(messages.length, STEPPED_HIGH)
    assert.deepEqual(trimHistorySteps(messages), messages)
  })

  it('cuts back to about the low mark once it passes the high mark, so the start stays put between cuts', () => {
    const over = exchanges(STEPPED_HIGH / 2 + 1)
    const cut = trimHistorySteps(over)
    assert.equal(cut.length, STEPPED_LOW)
    assert.deepEqual(cut, over.slice(over.length - STEPPED_LOW))
    // Growing again from there does not move the first message until the next cut.
    const grown = [...cut, ...exchanges(5)]
    assert.deepEqual(trimHistorySteps(grown)[0], cut[0])
  })

  it('never starts on a tool result or splits a tool call from its result', () => {
    const messages: VoiceMessage[] = [...exchanges(STEPPED_HIGH / 2 - 5)]
    for (let i = 0; i < 8; i += 1) messages.push(user(`t${i}`), call(`c${i}`), result(`c${i}`), say(`s${i}`))
    const cut = trimHistorySteps(messages)
    assert.ok(cut.length <= STEPPED_LOW)
    assert.equal(cut[0].role, 'user')
    assert.ok(typeof cut[0].content === 'string' || !cut[0].content.some((b) => b.type === 'tool_result'))
    const ids = new Set<string>()
    for (const m of cut) {
      if (typeof m.content === 'string') continue
      for (const b of m.content) {
        if (b.type === 'tool_use') ids.add(b.id as string)
        if (b.type === 'tool_result') assert.ok(ids.has(b.tool_use_id as string), 'tool result without its call')
      }
    }
  })
})

describe('a turn that one model declined and another finished', () => {
  const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } }
  const tool = { type: 'tool_use', id: 't1', name: 'get_next_question', input: {} }
  const before = { type: 'text', text: 'Let me ' }
  const after = { type: 'text', text: 'get one.' }

  it('is stored with its fallback block in place, and dropped when only that block is left', () => {
    const spoken: VoiceMessage = { role: 'assistant', content: [before, fallback, { type: 'thinking', thinking: '', signature: 's' }, after, tool] }
    assert.deepEqual(toStoredHistory([user('hi'), spoken, result('t1')]), [
      user('hi'),
      { role: 'assistant', content: [before, fallback, after, tool] },
      result('t1'),
    ])
    assert.deepEqual(toStoredHistory([user('hi'), { role: 'assistant', content: [fallback] }]), [user('hi')])
  })

  it('leaves no message with only that block when the student interrupts', () => {
    const turn: VoiceMessage[] = [user('hi'), { role: 'assistant', content: [before, fallback, after] }, user(FINISH_CUT_OFF_NOTE), say('Ready?')]
    assert.deepEqual(markInterrupted(turn, 'Let me get one.'), [user('hi'), say(`Let me get one. ${INTERRUPTED_NOTE}`)])
  })
})

describe('toStoredHistory', () => {
  it('v1 still slides a window of 30', () => {
    assert.equal(toStoredHistory(exchanges(25), 30, false).length, 30)
  })

  it('v2 keeps up to 40 and then steps back to 20', () => {
    assert.equal(toStoredHistory(exchanges(18), 30, true).length, 36)
    assert.equal(toStoredHistory(exchanges(21), 30, true).length, STEPPED_LOW)
  })
})
