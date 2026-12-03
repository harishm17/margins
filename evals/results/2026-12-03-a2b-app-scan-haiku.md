# A1 extraction eval: a2b-app-scan-haiku (2026-12-03)

Commit dcee9fd6. Each page of `evals/extraction/corpus.json` read once by each arm and scored against its hand-checked key (`score.py`). Scores are means over the pages that have the feature; `–` means no page of the class has it. A read that stopped early or did not parse counts as an empty read.

Cost (the reader arms on the Batch API at half the app's prices; the app arm live, estimated at the app's prices): app $0.02; total $0.02.

## scans

| Score | app (the app's reader) |
|---|---|
| Pages read | 3 |
| Words dropped (lower is better) | 11% |
| Words invented (lower is better) | 0% |
| Formulas exact | 61% |
| Formula symbols kept | 97% |
| Table cells found | 91% |
| Table shape right | 0% |
| Headings found | 100% |
| Heading levels right | 100% |
| Code lines kept | 0% |

## handwriting

| Score | app (the app's reader) |
|---|---|
| Pages read | 3 |
| Words dropped (lower is better) | 0% |
| Words invented (lower is better) | 0% |
| Formulas exact | 31% |
| Formula symbols kept | 78% |
| Headings found | 100% |
| Heading levels right | 100% |

## all

| Score | app (the app's reader) |
|---|---|
| Pages read | 6 |
| Words dropped (lower is better) | 6% |
| Words invented (lower is better) | 0% |
| Formulas exact | 46% |
| Formula symbols kept | 87% |
| Table cells found | 91% |
| Table shape right | 0% |
| Headings found | 100% |
| Heading levels right | 100% |
| Code lines kept | 0% |

## How each read ended

| Arm | ok |
|---|---|
| app | 6 |

## Pages

Words dropped / words invented per page and arm.

| Page | Class | app |
|---|---|---|
| os-scans-1 | scans | 0% / 0% |
| os-scans-2 | scans | 0% / 0% |
| ocw-scans-1 | scans | 34% / 0% |
| hw-1 | handwriting | 0% / 0% |
| hw-2 | handwriting | 0% / 0% |
| hw-3 | handwriting | 0% / 0% |
