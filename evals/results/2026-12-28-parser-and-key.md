# Retrieval eval: parser-and-key

- Date: 2026-12-28
- Code: `afb0ddd067`, search.py `8d36f875bf`
- Topics: 38, chunks: 326 (python-loops-functions 97, biology-cellular-respiration 68, psychology-learning-memory 161)
- K = 24 (the app's TOPIC_CHUNK_LIMIT), embeddings: `local:BAAI/bge-small-en-v1.5`
- Runtime: 75.5s total, 72.2s ingestion, 3.1s scoring

Relevance is by document section (see README): a chunk counts when it sits inside the topic's section. Averages are macro averages over topics.

## Overall

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 | same-doc share |
|---|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.978 | 0.277 | 0.974 | 0.929 | 1.000 | 0.995 |
| reference: vector cosine, query = name + description | 0.949 | 0.268 | 0.947 | 0.880 | 1.000 | 0.998 |
| reference: vector cosine, query = name + description + keywords | 0.973 | 0.275 | 0.974 | 0.920 | 1.000 | 1.000 |

Same ranked lists, cut shorter (how good is the ordering if fewer chunks are used):

| System | recall@5 | nDCG@5 | recall@10 | nDCG@10 |
|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.642 | 0.873 | 0.871 | 0.881 |
| reference: vector cosine, query = name + description | 0.581 | 0.799 | 0.797 | 0.810 |
| reference: vector cosine, query = name + description + keywords | 0.632 | 0.861 | 0.853 | 0.867 |

## Per document

### python-loops-functions (11 topics)

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 |
|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.964 | 0.307 | 0.955 | 0.904 | 1.000 |
| reference: vector cosine, query = name + description | 0.920 | 0.292 | 0.864 | 0.822 | 1.000 |
| reference: vector cosine, query = name + description + keywords | 0.961 | 0.307 | 0.955 | 0.891 | 1.000 |

### biology-cellular-respiration (11 topics)

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 |
|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.985 | 0.223 | 1.000 | 0.942 | 1.000 |
| reference: vector cosine, query = name + description | 1.000 | 0.227 | 0.955 | 0.926 | 1.000 |
| reference: vector cosine, query = name + description + keywords | 1.000 | 0.227 | 0.955 | 0.946 | 1.000 |

### psychology-learning-memory (16 topics)

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 |
|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.983 | 0.294 | 0.969 | 0.936 | 1.000 |
| reference: vector cosine, query = name + description | 0.934 | 0.279 | 1.000 | 0.888 | 1.000 |
| reference: vector cosine, query = name + description + keywords | 0.962 | 0.286 | 1.000 | 0.922 | 1.000 |

## Per topic

`|R|` is the number of relevant chunks. `rank` is the position of the first relevant chunk (0 = none returned). `kw-only` is the share of the hybrid result that was found only by the keyword match.

| Topic | doc | \|R\| | hybrid recall@24 | hybrid rank | hybrid kw-only | vector recall@24 | vector rank |
|---|---|---|---|---|---|---|---|
| py-while | python | 8 | 0.875 | 1 | 0.00 | 0.875 | 1 |
| py-for | python | 8 | 1.000 | 2 | 0.00 | 1.000 | 2 |
| py-range | python | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| py-nested | python | 8 | 1.000 | 1 | 0.04 | 1.000 | 1 |
| py-break-continue | python | 8 | 1.000 | 1 | 0.12 | 0.875 | 2 |
| py-loop-else | python | 4 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| py-define | python | 11 | 0.727 | 1 | 0.00 | 0.818 | 2 |
| py-scope | python | 9 | 1.000 | 1 | 0.04 | 0.889 | 1 |
| py-params | python | 9 | 1.000 | 1 | 0.04 | 0.778 | 1 |
| py-return | python | 9 | 1.000 | 1 | 0.04 | 0.889 | 1 |
| py-kwargs | python | 6 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-redox | biology | 3 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-atp | biology | 6 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-glycolysis | biology | 10 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-pyruvate | biology | 2 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-krebs | biology | 7 | 1.000 | 1 | 0.00 | 1.000 | 2 |
| bio-etc | biology | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-chemiosmosis | biology | 3 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-yield | biology | 2 | 1.000 | 1 | 0.04 | 1.000 | 1 |
| bio-ferment | biology | 7 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| bio-other-fuels | biology | 6 | 0.833 | 1 | 0.00 | 1.000 | 1 |
| bio-regulation | biology | 9 | 1.000 | 1 | 0.08 | 1.000 | 1 |
| psy-classical | psychology | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-cc-processes | psychology | 9 | 1.000 | 1 | 0.08 | 0.889 | 1 |
| psy-watson | psychology | 4 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-operant | psychology | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-reinf-punish | psychology | 6 | 1.000 | 2 | 0.04 | 1.000 | 1 |
| psy-schedules | psychology | 7 | 1.000 | 1 | 0.04 | 1.000 | 1 |
| psy-gambling | psychology | 3 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-bandura | psychology | 14 | 1.000 | 1 | 0.04 | 1.000 | 1 |
| psy-memory-stages | psychology | 10 | 0.900 | 1 | 0.00 | 0.900 | 1 |
| psy-explicit-implicit | psychology | 6 | 0.833 | 1 | 0.08 | 0.667 | 1 |
| psy-encoding | psychology | 6 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-brain | psychology | 7 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| psy-amnesia | psychology | 4 | 1.000 | 1 | 0.00 | 0.750 | 1 |
| psy-eyewitness | psychology | 12 | 1.000 | 1 | 0.08 | 0.917 | 1 |
| psy-forgetting | psychology | 11 | 1.000 | 1 | 0.04 | 0.818 | 1 |
| psy-mnemonics | psychology | 6 | 1.000 | 1 | 0.04 | 1.000 | 1 |

Rows are in topics.jsonl order. The JSON file has every topic's returned chunks (`top`, `*` = relevant).
