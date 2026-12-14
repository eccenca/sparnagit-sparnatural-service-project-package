<!-- markdownlint-disable MD012 MD013 MD024 MD033 -->
# Change Log

All notable changes to this Corporate Memory marketplace package will be documented in this file.
If the package contains content from external sources, the release notes of these sources are not copied here.

The format is based on [Keep a Changelog](http://keepachangelog.com/) and this project adheres to [Semantic Versioning](https://semver.org/)

## [14.2.0-10] 2026-12-14

### Added

- store mode: with `store` and `target`, *Save* writes the query as a resource described by a node shape (name, SPARQL, query JSON and a derived CONSTRUCT that exports every resource the query selects with its class and all statements about it and pointing at it; blank nodes are not supported), with the user's own rights; with `resource` a saved query opens again and is overwritten
  - saving uses the resource API of Explore, so the node shape validates the query and a graph with a `shui:versioningGraph` records every change; a change somebody else made in the meantime is reported before it is overwritten
  - `reference` names classes of reference data (municipalities, codes) whose resources are exported without the statements pointing at them; otherwise the export holds every record that shares a municipality with a selected one

## [14.2.0-8] 2026-12-11

### Changed

- mode *Shaped* checks the data only for what the shapes need (does a shaped property occur; its values only where the shape leaves the range open) instead of reading all statistics: same configuration, much faster (integration graph with 14 M triples 38 s → 5 s, its largest import alone 16 s → 5 s)
- relations with several target types list them in the order of the types, in every mode (was the incidental order of the statistics); a literal range takes the most frequent datatype

## [14.2.0-7] 2026-12-11

### Changed

- faster configuration for graphs with many imports: each readable graph of the import closure is read on its own and the parts are joined, with the same result (integration graph with 11 graphs: 131 s → 33 s; also for users who can read only some graphs)
- mode *Shaped* reads the statistics of the shaped types only
- package updates keep the configurations cached in the browser unless the way they are built changes

## [14.2.0-6] 2026-12-11

### Added

- map popups link resources to Explore, with the BKE chip next to them, like the table (in a new tab)
- expression assist for *Full text (Lucene)*: word completion from the index (for the line's type, in the chosen graph), field aliases (`label:`, `prefLabel:`, `notation:`, …), a live hit count or the syntax error, and chips for `AND` / `OR` / `NOT` / quotes / parentheses / `*` / `~`

### Fixed

- map popups inserted labels and values from the data into the page as HTML (script injection); they are escaped now


## [14.2.0-5] 2026-12-11

### Changed

- the configuration builds about twice as fast on large graphs: the property statistics run per class, relations and literals separately, at most four queries at a time (same result; 12.9 M triples: 31 s → 16 s), and no single query comes close to the time limit anymore


## [14.2.0-4] 2026-12-11

### Added

- full-text search with GraphDB's Lucene index (`cmembaseindex`): every type offers *Text → Full text (Lucene)*, which takes a Lucene expression (`glock AND 17`, `"…" OR walt*`, …); invalid expressions are reported readably
- type-ahead (*Find*) of relations to large types searches the Lucene index: word prefixes anywhere in the label, ranked by relevance
- parameter `fulltext`: name of the Lucene connector, `off` to disable


## [14.2.0-3] 2026-12-11

### Added

- incoming relations: without shapes (and in mode *Raw*) every relation found in the data is also offered in the reverse direction, marked with ⬅ (e.g. *Waffe → ⬅ sichergestellteWaffe → Sicherstellung*); with shapes, as before, only where a property shape declares `shui:inversePath true`


## [14.2.0-2] 2026-12-11

### Fixed

- icons given as inline images (`foaf:depiction` with a `data:image/…` IRI, as the CMEM shape editor stores them) were ignored and replaced by the default icon


## [14.2.0-1] 2026-12-11

### Changed

- Sparnatural 14.2.0 (see its [release notes](https://github.com/sparna-git/Sparnatural/releases/tag/14.2.0)); no change in behaviour for this package: the new in-browser `.rete` sources and the faceted-browsing improvements are not used here


## [14.1.0-2] 2026-11-26

### Added

- *Open in query editor* link above the results: opens the generated query (with `FROM <graph>`) in the query module
- query module enabled in the *Search* application view


## [14.1.0-1] 2026-11-26

First release, based on Sparnatural 14.1.0.

### Added

- application view *Search* with the query builder as first screen (integrations module), Explore and BKE
- Sparnatural 14.1.0 page, served from the Build project *Sparnatural Service*
- zero configuration: types, properties, labels from the data of the chosen graph (incl. `owl:imports`)
- shapes win: node and property shapes of the CMEM Shapes Catalog define what is offered (all or nothing)
- icons from `foaf:depiction` of shapes and classes
- result links to Explore (and optional further targets such as BKE) in the current application view
- modes *Shaped* (shapes win, default) and *Raw* (all data, shapes ignored), selectable in the header
- graph picker as an `owl:imports` tree, system graphs last; per-user configuration cache with *Rebuild*, optional SPARQL view
- maps: *Map* results tab for WKT and lat/long results, area filter for `geo:wktLiteral` properties (GeoSPARQL)
- CMEM look (colors taken from the surrounding CMEM page)
