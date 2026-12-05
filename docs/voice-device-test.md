# Voice device test

Run this before anything costly is rebuilt for voice (cloud speech output, cached audio). It shows whether voice practice is good enough on phones as it is today. Each session gives three numbers; the gates are below.

## What to test on

| Phone | Browser |
| --- | --- |
| iPhone | Safari |
| Android phone | Chrome |

Use the phone's own speaker, not headphones. Sit in a normal room (a quiet room with some ordinary noise: a fan, a street outside), with the phone about an arm's length away on a table. Use the production site, signed in as yourself, on the same network you normally use.

## What to run

On each phone, two sessions:

1. One practice session (the oral quiz).
2. One teach-back session.

In each session, speak at least 20 turns. Answer the way a student would: some short answers, some long ones. Within those turns, do these on purpose:

- Two deliberate interruptions. While the coach is talking, say a real sentence of at least two words ("wait, I don't get that"). Do this once early in a reply and once late. Exactly two per session, and write down what you said.
- Two pauses in the middle of an answer. Stop for about two seconds mid-sentence, then finish the thought. This is what shows cut-offs.

Do not touch the Interrupt button except once per session, so the report has at least one button interruption to tell apart from the spoken ones. Do not mute the coach.

## Find the session id

The page does not show it. After the session ends, look up the newest sessions in the database with your usual read-only access:

```sql
SELECT id, style, created_at FROM voice_drill_sessions ORDER BY created_at DESC LIMIT 5;
```

Match the style and the time to the session you just ran, and note the id next to the phone and the session type.

## Run the report

```
cd frontend
set -a && . ./.env && set +a
npx tsx scripts/voice-device-report.ts <session id>
# if you made a different number of deliberate interruptions:
npx tsx scripts/voice-device-report.ts <session id> --deliberate 3
```

It reads that one session's stored metrics (a single SELECT, nothing is written) and prints:

- turns, and voiced turns (the ones you spoke);
- the median and 95th percentile of the time from your last word to the coach's first sound;
- the cut-off count and rate;
- the interruptions by speech beside the number you made on purpose (2 unless you say otherwise), and each one with the words that triggered it and the share of those words found in the coach's current sentence (0 to 1);
- PASS, FAIL or CHECK for each gate (CHECK is only for the self-trigger gate).

A session keeps only the last 200 turn entries. The report says so if turns were dropped; at 20 to 40 turns this should not happen.

## The gates

Each session must pass all of them.

1. Zero self-triggered turns. The coach's own voice, picked up by the microphone, never cuts the coach off and never opens a turn. The report gives PASS when no interruption by speech has a share of 0.5 or more (a person saying "wait, what is that" shares a word like "is" at most) and the count does not exceed the number you made on purpose. Otherwise it gives CHECK and lists the ones to judge by ear: compare them with what you wrote down you said. A CHECK is settled by you, not by the script: every interruption listed must be one you really made.
2. Cut-offs under 5% of voiced turns. A cut-off is a turn that was sent while you were still talking: more of your words arrived within 4 seconds after it was sent and before the coach's first sound. A pause that is deliberately longer than the wait still counts, so do the two mid-answer pauses.
3. End of speech to first sound, median 1.5 seconds or less and 95th percentile 3 seconds or less. This runs from your last recognised word to the first audio of the coach's reply. A filler line does not count as the first sound.

## What to note by hand

Write these down during the session, because the report cannot see them:

- The coach cut off by something that was not you (a notification sound, a door, a cough), or the coach stopping mid-word for no reason.
- The coach going quiet for a long time with no filler line and no sign that it is working.
- Your words not being recognised, or recognised wrongly in a way that changed the meaning.
- The coach hearing itself: a reply that answers something the coach said, rather than something you said.
- Audio problems: the voice changing or crackling, sound coming out of the wrong place, the microphone permission asked again.
- A turn that sent too early without the report marking it (for example, you spoke after the coach had started its first sound).
- The screen locking, the browser tab being paused, or the session ending on its own.
- Anything on the Android phone or the iPhone that behaved differently from the other.

Put the report output and these notes together for each of the four sessions, then decide on the gates.
