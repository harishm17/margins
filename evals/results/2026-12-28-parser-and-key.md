# Retrieval eval: parser-and-key

- Date: 2026-12-28
- Code: `805ecad6ab`, search.py `8d36f875bf`
- Topics: 38, chunks: 331 (python-loops-functions 102, biology-cellular-respiration 68, psychology-learning-memory 161)
- K = 24 (the app's TOPIC_CHUNK_LIMIT), embeddings: `local:BAAI/bge-small-en-v1.5`
- Runtime: 147.0s total, 129.3s ingestion, 17.2s scoring

Relevance is by document section (see README): a chunk counts when it sits inside the topic's section. Averages are macro averages over topics.

## Overall

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 | same-doc share |
|---|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.977 | 0.281 | 0.974 | 0.931 | 1.000 | 0.996 |
| reference: vector cosine, query = name + description | 0.950 | 0.272 | 0.947 | 0.883 | 1.000 | 1.000 |
| reference: vector cosine, query = name + description + keywords | 0.971 | 0.279 | 0.961 | 0.919 | 1.000 | 1.000 |

Same ranked lists, cut shorter (how good is the ordering if fewer chunks are used):

| System | recall@5 | nDCG@5 | recall@10 | nDCG@10 |
|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.646 | 0.884 | 0.872 | 0.884 |
| reference: vector cosine, query = name + description | 0.582 | 0.804 | 0.794 | 0.811 |
| reference: vector cosine, query = name + description + keywords | 0.638 | 0.867 | 0.853 | 0.867 |

## Per document

### python-loops-functions (11 topics)

| System | recall@24 | precision@24 | MRR | nDCG@24 | hit@5 |
|---|---|---|---|---|---|
| app: hybrid_search_chunks (current) | 0.960 | 0.318 | 0.955 | 0.912 | 1.000 |
| reference: vector cosine, query = name + description | 0.923 | 0.307 | 0.864 | 0.832 | 1.000 |
| reference: vector cosine, query = name + description + keywords | 0.956 | 0.318 | 0.909 | 0.888 | 1.000 |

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
| py-while | python | 8 | 1.000 | 1 | 0.00 | 0.875 | 1 |
| py-for | python | 9 | 0.889 | 2 | 0.00 | 1.000 | 2 |
| py-range | python | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| py-nested | python | 8 | 1.000 | 1 | 0.04 | 1.000 | 1 |
| py-break-continue | python | 8 | 1.000 | 1 | 0.08 | 0.875 | 2 |
| py-loop-else | python | 5 | 1.000 | 1 | 0.00 | 1.000 | 1 |
| py-define | python | 12 | 0.667 | 1 | 0.00 | 0.833 | 2 |
| py-scope | python | 9 | 1.000 | 1 | 0.04 | 0.889 | 1 |
| py-params | python | 9 | 1.000 | 1 | 0.08 | 0.778 | 1 |
| py-return | python | 10 | 1.000 | 1 | 0.04 | 0.900 | 1 |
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
