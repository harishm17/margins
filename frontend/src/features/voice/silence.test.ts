import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { endOfTurnWaitMs } from './end-of-turn'
import {
  createUtteranceCollector,
  idleAction,
  continuesAnswer,
  classifyHeard,
  isEcho,
  isInterruption,
  overlapShare,
  type SpeechResult,
  type Timers,
} from './silence'

/** A clock the test moves by hand. */
function fakeTimers() {
  let now = 0
  let nextId = 1
  const scheduled = new Map<number, { at: number; fn: () => void }>()
  const timers: Timers = {
    set(fn, ms) {
      const id = nextId++
      scheduled.set(id, { at: now + ms, fn })
      return id
    },
    clear(handle) {
      scheduled.delete(handle as number)
    },
  }
  return {
    timers,
    now: () => now,
    pending: () => scheduled.size,
    advance(ms: number) {
      const target = now + ms
      while (true) {
        const due = [...scheduled.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        now = due[1].at
        scheduled.delete(due[0])
        due[1].fn()
      }
      now = target
    },
  }
}

const final = (transcript: string): SpeechResult => ({ transcript, isFinal: true })
const interim = (transcript: string): SpeechResult => ({ transcript, isFinal: false })

function setup(creditRef: { ms: number } = { ms: 0 }) {
  const clock = fakeTimers()
  const commits: string[] = []
  const waits: number[] = []
  const interims: string[] = []
  const collector = createUtteranceCollector({
    timers: clock.timers,
    now: clock.now,
    credit: () => creditRef.ms,
    onCommit: (text, info) => {
      commits.push(text)
      waits.push(info.waitedMs)
    },
    onInterim: (text) => interims.push(text),
  })
  return { clock, commits, waits, interims, collector }
}

describe('createUtteranceCollector', () => {
  it('commits a final result after the short-answer wait of 1.2 s, not before', () => {
    const { clock, commits, collector } = setup()
    collector.update([final('a hash function maps keys')])
    clock.advance(1199)
    assert.deepEqual(commits, [])
    clock.advance(1)
    assert.deepEqual(commits, ['a hash function maps keys'])
  })

  it('restarts the wait when a new result arrives and joins the final segments', () => {
    const { clock, commits, collector } = setup()
    collector.update([final('a hash function')])
    clock.advance(1000)
    collector.update([final('a hash function'), final('maps a key to a bucket')])
    clock.advance(1000)
    assert.deepEqual(commits, [])
    clock.advance(200)
    assert.deepEqual(commits, ['a hash function maps a key to a bucket'])
  })

  it('waits while the recognizer still reports interim text', () => {
    const { clock, commits, interims, collector } = setup()
    collector.update([final('because it visits'), interim('nodes in order')])
    clock.advance(1500)
    assert.deepEqual(commits, [])
    assert.equal(interims.at(-1), 'because it visits nodes in order')
    collector.update([final('because it visits nodes in order')])
    clock.advance(1200)
    assert.deepEqual(commits, ['because it visits nodes in order'])
  })


  it('commits an interim result that never finalises, after the stale wait', () => {
    const { clock, commits, collector } = setup()
    collector.update([interim('stuck phrase')])
    clock.advance(2499)
    assert.deepEqual(commits, [])
    clock.advance(1)
    assert.deepEqual(commits, ['stuck phrase'])
  })

  it('does not commit the same words twice and keeps counting from the committed length', () => {
    const { clock, commits, collector } = setup()
    collector.update([final('first answer')])
    clock.advance(1200)
    collector.update([final('first answer'), final('second answer')])
    clock.advance(1200)
    assert.deepEqual(commits, ['first answer', 'second answer'])
  })
})

describe('the time of the last word', () => {
  it('is not moved by an update that brings no new word (a noise hold), so a commit reports the whole quiet', () => {
    const { clock, waits, collector } = setup()
    collector.update([final('a hash function maps keys')])
    clock.advance(500)
    collector.update([final('a hash function maps keys')])
    clock.advance(1200)
    assert.deepEqual(waits, [1700])
  })

  it('keeps the quiet a cloud segment had already passed, on the timer and on Done', () => {
    const credit = { ms: 0 }
    const { clock, waits, collector } = setup(credit)
    // The segment closed after 800 ms of quiet and its final words arrive now.
    credit.ms = 800
    collector.update([final('a hash function maps keys')])
    // The noise hold sends the same words again with no credit: the wait restarts but the last word stays.
    clock.advance(100)
    credit.ms = 0
    collector.update([final('a hash function maps keys')])
    clock.advance(50)
    collector.flush()
    assert.deepEqual(waits, [950])
  })

  it('is not moved by a final that only changes case or punctuation (normalised words, not raw text)', () => {
    const { clock, waits, collector } = setup()
    collector.update([final('a hash function maps keys')])
    clock.advance(500)
    collector.update([final('A hash function, maps keys.')])
    clock.advance(1200)
    assert.deepEqual(waits, [1700])
  })
})

describe('the adaptive wait', () => {
  function adaptive(listenFor: () => 'short_answer' | 'explanation') {
    const clock = fakeTimers()
    const commits: { text: string; waitedMs: number; early: boolean }[] = []
    const holds: boolean[] = []
    let at = 0
    const collector = createUtteranceCollector({
      timers: clock.timers,
      now: () => at,
      waitMs: ({ text }) => endOfTurnWaitMs({ listenFor: listenFor(), text }),
      onCommit: (text, info) => commits.push({ text, ...info }),
      onHold: (holding) => holds.push(holding),
    })
    return {
      collector,
      commits,
      holds,
      advance(ms: number) {
        clock.advance(ms)
        at += ms
      },
    }
  }

  it('waits longer for an explanation than for a short answer', () => {
    const quick = adaptive(() => 'short_answer')
    quick.collector.update([final('it is a stack')])
    quick.advance(1200)
    assert.equal(quick.commits.length, 1)

    const long = adaptive(() => 'explanation')
    long.collector.update([final('it is a stack')])
    long.advance(2199)
    assert.equal(long.commits.length, 0)
    long.advance(1)
    assert.equal(long.commits[0].text, 'it is a stack')
    assert.equal(long.commits[0].early, false)
  })

  it('holds the turn when the last word is a continuation word, up to the cap', () => {
    const { collector, commits, advance } = adaptive(() => 'explanation')
    collector.update([final('it works by going to the')])
    advance(3699)
    assert.equal(commits.length, 0)
    advance(1)
    assert.equal(commits.length, 1)
    // Never past 4 s, even for stale interim text.
    const stale = adaptive(() => 'explanation')
    stale.collector.update([interim('it works by going to the')])
    stale.advance(3699)
    assert.equal(stale.commits.length, 0)
    stale.advance(1)
    assert.equal(stale.commits.length, 1)
  })

})

describe('isEcho', () => {
  const spoken = 'Right. Each level is one step further from the start, so BFS finds the shortest path.'

  it('spots a fragment of the coach text', () => {
    assert.equal(isEcho('each level is one step', spoken), true)
    assert.equal(isEcho('Shortest path.', spoken), true)
  })

  it('lets a real interruption through', () => {
    assert.equal(isEcho('wait can you repeat the question', spoken), false)
    assert.equal(isEcho('stop', spoken), false)
  })

})

describe('what the coach has voiced', () => {
  const coach = 'A hash table maps keys to buckets, so lookups take constant time on average.'

  it('ignores the misfires a phone speaker causes: one echoed word, a nod, a misheard ending, an echoed word plus one new word', () => {
    for (const heard of ['buckets', 'yeah okay', 'constant lookups', 'buckets please', 'hmm', 'bucket lookup time', 'the hash table']) {
      assert.equal(isInterruption(heard, coach), false, heard)
    }
  })

  it('lets a person through with two words the coach did not voice, including the short questions people really say', () => {
    for (const heard of ['wait, no', 'sorry what', 'can you repeat that', 'wait what', 'say that again', 'yeah okay but why']) {
      assert.equal(isInterruption(heard, coach), true, heard)
    }
  })

  it('folds word endings with a real stemmer, and keeps unrelated words apart', () => {
    const same: [string, string][] = [
      ['node', 'nodes'],
      ['value', 'values'],
      ['store', 'stores'],
      ['store', 'stored'],
      ['entry', 'entries'],
    ]
    // One voiced word and the same word in another form: not two new words, so not an interruption.
    for (const [voiced, heard] of same) {
      assert.equal(isInterruption(`${heard} ${heard}x`, `the ${voiced}`), false, `${voiced}/${heard}`)
      assert.equal(overlapShare(heard, voiced), 1, `${voiced}/${heard}`)
    }
    // notes/noted both stem to "note", so they merge (harmless: both are forms of one word). The others stay apart.
    assert.equal(overlapShare('notes', 'noted'), 1)
    assert.equal(overlapShare('hated', 'hat'), 0)
    assert.equal(overlapShare('str', 'string'), 0)
  })

  it('treats a short interruption phrase as an interruption whatever the coach said', () => {
    for (const heard of ['stop', 'wait', 'hold on', 'no no', 'excuse me', 'sorry', "I'm lost", 'go back', 'repeat that', 'say that again', 'hold on a second']) {
      assert.equal(isInterruption(heard, 'stop wait hold on no no excuse me sorry lost go back repeat that say that again'), true, heard)
    }
    // A bare "no" is the coach's own word ("No, ..."), so it is not a phrase.
    assert.equal(isInterruption('no', 'No, that is not right.'), false)
  })

  it('does not take the coach saying the same thing in other word forms for a person (the probe: nodes store values)', () => {
    assert.equal(isInterruption('nodes store values', 'Each node stores a value and a pointer to the next node.'), false)
  })

  it('never lets the coach hand itself up: its own sentences heard back are echo, and a real "wait" still interrupts (the bug: a phrase skipped the echo check)', () => {
    const state = { echoWindow: true, coachActive: true }
    const cases: [string, string][] = [
      ['Sorry, I meant the left child.', 'Sorry, I meant the left child, not the right one.'],
      ['No, no, the hash is computed first.', 'No, no, the hash is computed first, then the bucket is chosen.'],
      ['wait', 'Wait until the loop finishes before reading the result.'],
    ]
    for (const [heard, coachSaid] of cases) assert.equal(classifyHeard(heard, coachSaid, state), 'echo', heard)
    assert.equal(classifyHeard('wait', 'Each level is one step further from the start.', state), 'interruption')
    assert.equal(classifyHeard('wait', 'Each level is one step further.', { echoWindow: true, coachActive: false }), 'other')
  })

  it('counts distinct new words: one new word said twice is still one', () => {
    assert.equal(isInterruption('resizing resizing', coach), false)
  })

  it('counts only what has been voiced: words still to come are not echo', () => {
    assert.equal(isInterruption('lookups constant', 'A hash table maps keys to buckets.'), true)
  })

  it('marks a continuation of the answer by one new word, and never the coach echoing the previous reply', () => {
    const previous = 'Good. Now explain how a hash table handles collisions.'
    assert.equal(continuesAnswer('and also resizing', previous), true)
    assert.equal(continuesAnswer('hash table collisions', previous), false)
    assert.equal(continuesAnswer('yeah', previous), false)
  })

  it('gives the share of the heard words that the coach voiced', () => {
    assert.equal(overlapShare('buckets please', coach), 0.5)
    assert.equal(overlapShare('wait, so what is that', coach), 0)
    assert.equal(overlapShare('bucket lookup', coach), 1)
    assert.equal(overlapShare('', coach), 0)
  })
})

describe('idleAction', () => {
  const base = { inputMode: 'voice' as const, gentleShown: false, waitingForAnswer: true }

  it('gives a silent voice student one gentle line, and not before 10 s', () => {
    assert.equal(idleAction({ ...base, idleMs: 0 }), 'none')
    assert.equal(idleAction({ ...base, idleMs: 9_999 }), 'none')
    assert.equal(idleAction({ ...base, idleMs: 10_000 }), 'gentle')
    assert.equal(idleAction({ ...base, idleMs: 30_000 }), 'gentle')
  })


  it('ends the session after two minutes of silence', () => {
    assert.equal(idleAction({ ...base, idleMs: 119_999, gentleShown: true }), 'none')
    assert.equal(idleAction({ ...base, idleMs: 120_000, gentleShown: true }), 'end')
    assert.equal(idleAction({ ...base, idleMs: 120_000, waitingForAnswer: false }), 'end')
  })
})
