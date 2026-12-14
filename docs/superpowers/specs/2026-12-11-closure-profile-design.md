# Per-graph statistics of an import closure

Status: implemented (`src/lib/profile.js`, `stats.collectStats` options `listGraphs` and `focus`,
`config.shapesFocus`, `cache.CONFIG_VERSION`).

## Problem

The configuration of an integration graph (13 triples, `owl:imports` of 10 graphs, 14 M triples in total) took
131 s, the one of its largest import alone (`records`, 12.9 M) 16 s. Measured on GraphDB 11.5.3, CMEM docker.localhost:

| Delikt triples (`?s a Delikt ; ?p ?o`), COUNT | time |
|---|---|
| `FROM <records>` | 4.8 s |
| `FROM <records> FROM <catalog>` (1 043 triples) | 9.1 s |
| all 11 graphs (`FROM`, `FROM NAMED` + `GRAPH ?g`, or `default-graph-uri`) | 43–46 s |
| no dataset, `GRAPH ?g { … }` (admin) | 4.3 s |
| no dataset, `GRAPH ?g { … }`, user who may read only some graphs | 43.6 s |

GraphDB looks a pattern up once per graph of the dataset: the cost grows with the number of graphs, not their size.
DataPlatform rewrites the queries of users with restricted read access to a dataset of their readable graphs, so a
dataset-free query only helps users who may read everything. Releases made it worse in practice: the cache key held
the build id, so every release rebuilt every configuration.

## Decision

1. **Per graph, joined pairwise** (`profile.js`). The readable graphs (`/dataplatform/graphs/list`, 74 ms) of the
   closure (breadth first over `owl:imports`, unreadable graphs and their imports left out — naming one in a query is
   an "Illegal access" error), each with its types and size. Then, all with constant `GRAPH <g>`:
   - per class and graph: local relations (object types in the same graph) and literals;
   - `obj` G→A: subject type and triple in G, object type in A;
   - `subj` A→G: subject type in A, triple in G (literals, object types in G);
   - `subjobj` A→G→A2: subject type in A, triple in G, object type in A2 — only after `subj` A→G found relations.
   A join starts from the smaller side: a subquery over G's triples when G has fewer triples than A has type
   statements, else the type statements of A (measured 0.5 s vs 8.5 s, and 1.3 s vs 17.6 s the other way round).
   Graphs without the wanted classes are never the subject side. 4 queries at a time, largest first.
   `FROM <g>` is not an option: CMEM expands it to the imports of g.
2. **Shapes mode probes** (14.2.0-8, `probe.js`; 14.2.0-7 profiled the shaped classes only, which saved nothing on
   the integration graph, where every class has a shape): the classes are read first (one exact count query on the
   closure), then the shapes; `config.shapesFocus()` gives the applicable shapes. Of the 155 property shapes, 151
   name their range (`sh:datatype` or an offered `sh:class`): an `ASK { ?s a C ; p ?o }` on the closure decides them,
   GraphDB stops at the first match. The others get an exact range query for that class and path (with counts: the
   most frequent datatype first), inverse paths the observed domains (`LIMIT 1` when the shape names an offered
   class), label paths one datatype (hidden label property). Worst probe: a path frequent elsewhere but absent for the
   class, no early stop (1.5 s on 10 graphs); an unused path takes 30 ms. Path lists in the profile queries were no
   alternative: `VALUES ?p` or `FILTER(?p IN …)` made GraphDB scan those predicates first (Delikt: 7.5 s without,
   21 s with the 57 shape paths).
   Range classes are ordered by the types list in every mode (the order of statistics rows is incidental; probes have
   no row order to copy).
   Raw/statistics mode cannot probe: it has to discover every property, and the scan `?s a C ; ?p ?o` is ~70 % of a
   profile query (Delikt 5.1 of 7.1 s; one sample object per property: also 5.1 s). Less would mean fewer subjects,
   i.e. missed rare properties.
3. **Cache key** `cache.CONFIG_VERSION` instead of the build id; `test/cache.test.js` hashes the code that builds a
   cached configuration and fails until version and hash are recorded.

Rejected: profiling each graph without joins (loses 18 of 173 facts of the integration graph — e.g. *Delikt
deliktart → Concept*, typed in `catalog`, or *Registerperson entsprichtPerson → Person*, a link graph between two
others); sampling object types (can miss rare ranges); the DataPlatform `explore/facets` and `vocabusage` APIs (no
ranges, not per class, slower).

## Verification

Unit tests answer the queries from an in-memory quad store and compare the joined profile with a brute-force profile
of the merged closure (cycles, unreadable graphs, subject and object types in other graphs, a graph outside the
closure, focus). Against the instance (store idle before each run, checked with the query status API):

| integration graph | before | after | facts |
|---|---|---|---|
| admin | 131 s | 32.7 s, 265 queries | 127, same as the graph-free profile of the closure |
| user without `waffenregister` | 122 s | 28.5 s, 193 queries | 112, same as before |
| `records` alone (admin) | 15.2 s | 16.6 s → size query skipped for one graph | 51, same as before |

Shapes mode with probes (14.2.0-8) gives the same model as with the full statistics: integration graph admin
38 s → 4.7 s (201 queries), restricted user 29 s → 4.2 s, `records` 16 s → 4.9 s.
