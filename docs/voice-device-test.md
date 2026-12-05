# Voice device test

Run this before anything costly is rebuilt for voice (cloud speech output, cached audio). It shows whether voice practice is good enough on phones as it is today. Each session gives the numbers behind the gates below.

## What to test on

| Phone | Browser |
| --- | --- |
| iPhone | Safari |
| Android phone | Chrome |

Use the phone's own speaker, not headphones. Sit in a normal room (quiet, with some ordinary noise: a fan, a street outside), with the phone about an arm's length away on a table. Use the production site, signed in with your own account, on the network you normally use.

Write down which phone and which browser (with its version) each session used. The report prints which recognizer heard each turn, and that differs by browser, so the note is what ties a result to a device.

## What to run

On each phone, two sessions:

1. One practice session (the oral quiz).
2. One teach-back session.

In each session, speak at least 40 turns. Forty is the smallest count where the cut-off gate means something: at 20 turns a single cut-off is already 5%. If a session is shorter, the report says CHECK for that gate and not PASS. Answer the way a student would: some short answers, some long ones. Within those turns, do these on purpose:

- Exactly two deliberate interruptions. While the coach is talking, say a real sentence of at least two words ("wait, I don't get that"). Do this once early in a reply and once late. Write down what you said.
- Two short pauses in the middle of an answer. Stop for about one second mid-sentence, then finish the thought. One second is shorter than every wait the coach uses (the shortest is 1.2 seconds), so a normal thinking pause must not make the coach answer. If the coach does answer into one, that is a real cut-off and it counts against the gate: the test does not excuse it. Write down how many pauses you made.

Do not touch the Interrupt button except once per session, so the report can tell it apart from the spoken interruptions. Do not mute the coach: a turn with no reply audio cannot be timed.

## Find the session id

The page does not show it. After the session ends, look it up by your account and the time of the session. Send the time of each session, the account email, the phone and the browser to the developer, who runs the lookup:

```sql
SELECT s.id, s.style, s.created_at
FROM voice_drill_sessions s
JOIN users u ON u.id = s.user_id
WHERE u.email = '<account email>'
ORDER BY s.created_at DESC
LIMIT 5;
```

Match the style and the time to the session you ran, and note the id next to the phone and the session type.

## Run the report

The report reads the production database, so it must run with a read-only database login (a login that can only SELECT). `docs/deployment/RAILWAY.md` says how to reach the production database (there is no public port; it describes the temporary TCP proxy and `DATABASE_PUBLIC_URL`). Use a read-only login there, and remove the proxy afterwards. The script never prints the database address.

```
cd frontend
set -a && . ./.env && set +a      # with DATABASE_URL pointing at the read-only login
npx tsx scripts/voice-device-report.ts <session id> --deliberate 2 --pauses 2
```

`--deliberate` is how many interruptions by speech you made (2 unless you did otherwise). `--pauses` is how many mid-answer pauses you made. It reads that one session's stored metrics (a single SELECT, nothing is written) and prints:

- turns, voiced turns (the ones you spoke), and which recognizer heard each voiced turn;
- the median and 95th percentile of the time from your last word to the coach's first sound, and the same with the turns that never got a sound counted at the least they waited;
- the cut-off count and rate, and how many cut-offs were beyond your deliberate pauses;
- the interruptions by speech beside the number you made on purpose, each with its words and the share of those words that the coach had voiced (0 to 1);
- the answers that began while the coach was sounding or within 1.5 seconds after it, each with its first words and the share of them that the coach had voiced (picked by timing alone, since a misheard echo passes every word test);
- PASS, FAIL or CHECK for each gate.

A session keeps only the last 200 turn entries. The report says so if turns were dropped; at 40 to 80 turns this should not happen.

## The gates

Each session must pass all of them. PASS means the data shows the gate holds. CHECK means the data cannot show it, so a person has to settle it; it is never a pass.

1. Zero self-triggered turns. The coach's own voice, picked up by the microphone, never cuts the coach off and never opens a turn. The gate is PASS only when all of these hold: the number of interruptions by speech equals the number you made on purpose; none of them has a share of 0.5 or more; and no answer that began during or within 1.5 seconds after the coach's sound is mostly (share 0.5 or more) the coach's own words. Otherwise it is CHECK and lists the cause:
   - more interruptions than you made: some were the coach hearing itself, so compare the listed words with what you wrote down;
   - fewer than you made: your interruptions were not heard by speech. On an iPhone the browser's recognizer is switched off while the coach speaks, so only the button works there; this means the coach's own voice was never tested during speech on that device, and the gate cannot pass on it;
   - an answer that began in or just after the coach's sound with half or more of its words the coach's own: either you repeated it, or the coach opened the turn itself; the report lists its first words, so judge by what you remember saying. A quick answer that reuses a word or two from the question is fine.
2. Cut-offs under 5% of voiced turns. A cut-off is a turn that was sent while you were still talking: more of your words arrived after the turn was sent and before the coach's first sound, within 4 seconds of your last word before the pause (4 seconds is the longest wait the coach ever uses). The gate fails at 5% or more, and is CHECK below 40 voiced turns. Words that cut a turn off and also cut the coach off count as a cut-off only, not as an interruption.
3. End of speech to first sound, median 1.5 seconds or less and 95th percentile 3 seconds or less. This runs from your last recognised word to the first audio of the coach's reply. A filler line does not count as the first sound. For an even number of turns the median is the upper of the two middle values. Turns that never got a reply sound (interrupted, failed, muted) cannot be timed, and they are usually the slow ones, so the report counts them at the least they waited: if that already breaks the limit, the gate fails; if some turns have no time at all, the gate is CHECK.

## What to note by hand

Write these down during the session, because the report cannot see them:

- The phone, the browser and its version, for each session.
- Each deliberate interruption (what you said) and the number of pauses you made.
- The coach cut off by something that was not you (a notification sound, a door, a cough), or the coach stopping mid-word for no reason.
- The coach going quiet for a long time with no filler line and no sign that it is working.
- Your words not being recognised, or recognised wrongly in a way that changed the meaning.
- The coach hearing itself: a reply that answers something the coach said, rather than something you said.
- Audio problems: the voice changing or crackling, sound coming out of the wrong place, the microphone permission asked again.
- A turn that sent too early without the report marking it.
- The screen locking, the browser tab being paused, or the session ending on its own.
- Anything on one phone that behaved differently from the other.

Put the report output and these notes together for each of the four sessions, then decide on the gates.
