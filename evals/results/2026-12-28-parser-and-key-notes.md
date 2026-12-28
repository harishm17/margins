# Answer key check after the parser changes (2026-12-28)

The retrieval answer key was written on 2026-10-20 against the chunks the parser made then. The parser has changed since, so the key was checked again topic by topic.

## How it was checked

The October chunks were rebuilt with the October code (`701a42cb`). They match the structure recorded in `corpus.json` exactly: 74, 70 and 162 chunks, with the same hashes. For each of the 38 topics, the text it selected in October was looked up in today's chunks (runs of six words that only that topic's chunks had), and compared with what its spec selects today.

## What changed

| Document | Chunks then | Chunks now |
|---|---|---|
| python-loops-functions | 74 | 102 |
| biology-cellular-respiration | 70 | 68 |
| psychology-learning-memory | 162 | 161 |

- **28 topics that name a section:** no edit. Each still selects its October passage (92% or more of the wording). Two needed parser fixes in this change first: "ATP in Living Systems" had been read into a figure caption, and pages that fall back to the PDF's text layer had lost their headings.
- **10 psychology topics that name chunk numbers:** nine still point at the same passage. `psy-mnemonics` moved from 152-157 to 151-156, because "Forgetting", just before it, is now 11 chunks and not 12. The old numbers missed "Memory-Enhancing Strategies", where the passage starts, and took in "How to Study Effectively", which the topic never covered.
- `corpus.json` has the new chunk counts and hashes.

No topic was widened by hand. The Python topics select more chunks than before because their sections now hold text the October parser left out (exercises, video links, figures).

## Result

One run, local embeddings, no paid call. App retrieval, 38 topics, K = 24:

| Run | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 | recall@5 | recall@10 |
|---|---|---|---|---|---|---|---|
| 2026-10-20-rrf (306 chunks) | 0.989 | 0.265 | 0.961 | 0.932 | 1.000 | 0.684 | 0.876 |
| 2026-12-28-parser-and-key (331 chunks) | 0.977 | 0.281 | 0.974 | 0.931 | 1.000 | 0.646 | 0.872 |

The chunks and `search.py` both changed between the runs, so the small differences are not a measure of either alone.

Recall is lower in the Python chapter only (1.000 to 0.960). Two topics miss chunks there, and all five are text the October parser did not have:

- `py-define` misses a video link, two exercises ("Cinema concession stand", "Terms and conditions prompt") and a chunk that holds only a page header and two figure marks.
- `py-for` misses a chunk that holds only page headers and two figure marks.

They stay in the key because they are inside the topic's section, which is the rule for every topic. `bio-other-fuels`, `psy-memory-stages` and `psy-explicit-implicit` miss one chunk each, as they did in October.

The app reads 16 pages of these chapters from an image with a model (11 Python, 1 biology, 4 psychology). This run makes no paid call, so it used the parser's text for those pages.
