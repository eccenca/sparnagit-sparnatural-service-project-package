<!-- markdownlint-disable MD013 MD041 -->
<!--
    This Markdown DOCUMENTATION is shipped with the package.

    Start this Markdown with additional package details, not with the package
    name or description. The marketplace frontend already displays `package_name`
    and `package_description` before this content.
-->

This package brings [Sparnatural](https://sparnatural.eu/), a visual query builder for knowledge graphs, into
Corporate Memory. Domain users find resources by their types, properties and relations, step by step, without
writing SPARQL. Nobody has to write a Sparnatural configuration: the query builder configures itself from the data
of the chosen graph, and from the CMEM shapes wherever they exist.

The package installs:

- **Application view *Search*** (`sparnatural`): the query builder is the first screen (integrations module first),
  next to Explore, the Business Knowledge Editor (BKE) and the query module.
- **Build project *Sparnatural Service*** (`sparnatural-service`): serves the page
  `/dataintegration/workspace/projects/sparnatural-service/browse/sparnatural.html` and the libraries it needs. No
  server-side component, no Python plugin.

## How it works

1. Pick a **graph** (or keep *All graphs*). A graph includes the graphs it imports (`owl:imports`), as everywhere in
   Corporate Memory; the picker shows this as a tree (imported graphs below their importing graph), with system and
   Build project graphs at the end.
2. The page reads which **types** (classes) have resources in the graph, which **properties** connect them, and
   their labels and icons.
3. **Mode *Shaped* (default) — shapes win:** if the central *CMEM Shapes Catalog* (`https://vocab.eccenca.com/shacl/`
   and its imports) has a node shape for at least one of these types, the query builder offers exactly the shaped
   types and their property shapes (names, order and ranges from the shapes) and hides everything else; an incoming
   relation is offered when a property shape declares it with `shui:inversePath true`. Without applicable shapes it
   offers every type and property found in the data.
   **Mode *Raw*:** ignores the shapes and offers every type, relation and value property found in the data — useful
   when the shapes are incomplete. Switch with the *Mode* selector in the header.
   Without shapes (and in *Raw*), every relation is also offered in the **incoming** direction, marked with ⬅ and
   listed after the outgoing ones: if *Sicherstellung → sichergestellteWaffe → Waffe* is in the data, *Waffe* offers
   *⬅ sichergestellteWaffe → Sicherstellung*.
4. **Icons** come from `foaf:depiction` (image URL, or an inline `data:image/…` IRI as the CMEM shape editor stores
   it) of the node shape, else of the class — the usual CMEM way to declare icons. A Sparnatural `volipi:iconName`
   (Font Awesome class) is used when there is no depiction.
5. Value properties (text, numbers, dates, yes/no) are listed under the pseudo-types *Text*, *Number*, *Date* … in
   the second dropdown: for example *Hardware → Number → width (mm)*.
6. Results show **labels**; every resource links to **Explore**, with a **BKE** button next to it (new tab, same
   application view, same graph).

Everything runs in the browser with the session of the logged-in user, so Corporate Memory's access rules apply to
the configuration and to every result.

### Open the query in the query editor

Above the results, **Open in query editor ↗** opens the generated SPARQL query in the query module of the current
application view (new tab). When a graph is selected, the query gets a `FROM <graph>` clause, so it returns the same
results there. The application view must have the query module enabled (the *Search* view does).

### Maps

- **Map of results:** the *Map* tab next to *Table* shows results that contain geometries:
  - values of type `geo:wktLiteral` (GeoSPARQL WKT, e.g. via `geo:asWKT`), or
  - a latitude and a longitude column (properties whose name contains *lat* / *long*, e.g. `wgs84_pos:lat` and
    `wgs84_pos:long`).

  Add these properties to the search (e.g. *Supplier → Text → lat* and, with *And*, *Supplier → Text → long*, each
  with *Any*) and make them visible with the eye icon, then open *Map*.
- **Filter by area:** properties with `geo:wktLiteral` values appear as the type *Location*; *Open Map* lets you draw
  a rectangle or polygon, and the search keeps only geometries within it (GeoSPARQL `geof:sfWithin`). This needs a
  store with GeoSPARQL support (GraphDB: GeoSPARQL plugin enabled).
- **Popups:** clicking a marker shows the result's values; resources link to Explore with the BKE chip next to them,
  like in the table (both open in a new tab, see the `links` parameter).
- The background maps are loaded from `tile.openstreetmap.org`. In networks without internet access the map shows
  the geometries without background tiles.

### Full-text search (GraphDB Lucene)

When the store is GraphDB with Corporate Memory's Lucene index (`cmembaseindex`, built from label-like properties
such as `rdfs:label`, `skos:prefLabel`, `skos:notation`, `rdfs:comment`, `dct:title`), the page uses it in two places:

- **Full text criterion:** every type offers *Text → Full text (Lucene)*. Its value is a
  [Lucene query](https://lucene.apache.org/core/9_0_0/queryparser/org/apache/lucene/queryparser/classic/package-summary.html)
  over all indexed properties of the resource, for example `glock AND 17`, `"Waffe SN-0E8EF4621D" OR 024988*`,
  `walt*`, `mueller~`, `NOT test`. The index splits text at spaces and punctuation such as `-`: search `0E8EF*`
  rather than `SN-0E8EF*`. An invalid expression is reported with its position.
- **Expression assist:** while you type in the *Full text* box, a panel below it helps:
  - **Words:** after two letters, words from the index that start with them, for the type of the line and in the
    chosen graph. Pick one with the mouse, or with ↓ / ↑ and Enter (or Tab).
  - **Fields:** `label:`, `prefLabel:`, `notation:`, `comment:`, `title:`, … restrict a word to one property, e.g.
    `label:0437*`. Typing `lab` offers `label:`.
  - **Hit count:** how many resources of the line's type the expression finds (the search returns the same number),
    or what is wrong with it: an open `"` or `(`, or Lucene's own message with the position.
  - **Chips** insert `AND`, `OR`, `NOT`, quotes and parentheses (around the selected text), `*` and `~`.

  Lucene matches whole words: `sicherst` finds nothing, `sicherst*` or the suggested *Sicherstellung* does.
- **Type-ahead:** the *Find* box of relations to types with many instances searches the index: every typed word is a
  prefix, words anywhere in the label match, and the suggestions are ranked by relevance.

The index covers all graphs; the results are still limited to the chosen graph, since the found resources must have
their type there. Without the index (other stores, or another index name) both fall back to Sparnatural's own
behaviour. The parameter `fulltext` names another Lucene connector or switches the feature off.

### Configuration cache and *Rebuild*

The generated configuration is kept in the browser for 24 hours, per user, graph and language. The header shows when
it was built. Click **Rebuild** after data or shapes have changed. A package update keeps the kept configurations
unless it changes how they are built.

Building it reads each graph of the import closure on its own and joins the parts (relations whose types live in
different graphs included): a closure of many graphs costs about as much as its graphs together, not their number
times the whole. Only graphs you can read take part. In mode *Shaped*, the page only checks what the shapes need:
whether each shaped property occurs, and its values only where the shape leaves the range open.

## Use it in your own application view

Add a tab to the integrations module of any application view and point it to the page. Parameters go after `#`
(query parameters `?…` work as well):

```text
/dataintegration/workspace/projects/sparnatural-service/browse/sparnatural.html#graph=http://example.org/my-graph/
```

| Parameter | Default | Effect |
|---|---|---|
| `graph` | none (all graphs) | Context graph. With a graph, the graph picker is hidden. |
| `picker` | `true` without `graph`, else `false` | Show the graph picker. |
| `mode` | `shaped` | `raw`: ignore the shapes, configure from all data (`shapes=off` works as well). |
| `sparql` | `false` | `true`: show the generated SPARQL query. |
| `lang` | browser language | Language of labels (the Sparnatural interface itself exists in English and French). |
| `limit` | `1000` | Maximum number of results. |
| `links` | Explore and BKE (see below) | Link targets per result, see below. |
| `fulltext` | `cmembaseindex` | Name of the GraphDB Lucene connector for full-text search; `off` disables it. |

### Save queries into the knowledge graph (store mode)

With `store` and `target`, a field for the name of the query and a **Save** button appear in the header. *Save* writes
the query as a resource described by a node shape, with your own rights. Which class and which properties hold it is
up to the caller, so an application can keep queries in its own model:

| Parameter | Default | Effect |
|---|---|---|
| `store` | none | IRI of the `sh:NodeShape` that describes a saved query. Its `sh:targetClass` becomes the class of a new one. Only shapes in a graph typed `shui:ShapeCatalog` are used. |
| `target` | none | IRI of the graph to write into. |
| `resource` | none | IRI of a saved query: *Save* overwrites it, and the page opens it again (name and query). Without it, *Save* mints a new IRI. |
| `mint` | `{target}query/` | Prefix of new query IRIs; a UUID is appended. |
| `select` | none | Property that holds the SPARQL SELECT. |
| `json` | none | Property that holds Sparnatural's query JSON; needed to open a saved query again. |
| `construct` | none | Property that holds the derived CONSTRUCT (see below). |
| `link` | none | Property that links the resource `target` to a new query. |
| `provenance` | none | Property that links every exported resource to the query in the CONSTRUCT. |
| `reference` | none | Class IRIs, separated by whitespace, of reference data such as municipalities or codes: the CONSTRUCT exports their resources without the statements pointing at them. |
| `reload` | `false` | `true`: reload the surrounding page after saving, so that it shows what was written. |

The name is always written to `rdfs:label`; all values are plain strings. Saving uses the same API as the forms in
Explore, which has these effects:

- **Versioning**: in a graph with a `shui:versioningGraph`, every save is recorded with the user, the time, and the old
  and new values. A new query with `link` gives two entries, one for the query and one for `target`.
- **Validation**: the node shape is checked before anything is written; a violation stops the save and is shown.
- **Read-only fields**: properties with `shui:readOnly` in the node shape are written all the same. Protect `select`,
  `json` and `construct` that way if they should only be changed here.
- **Concurrent changes**: if the saved query was changed since you opened it, *Save* says so and writes nothing.
  Saving again replaces that change.

The CONSTRUCT exports the resources the query selects, so that every class can become a table downstream (for
example in PostgreSQL). The query decides *which* resources; what is analysed about them comes later, so each one is
exported with all its data. The SELECT runs without its result limit, and for every variable of the query - also the
ones hidden in the results, such as a resource the query only walks through - the export holds:

- the resource with the class the query selected it by (a variable without a class keeps the types it has),
- every statement about it and every statement pointing at it (its symmetric concise bounded description);
  for a resource of a `reference` class only the statements about it, because every record in the data points at a
  municipality or a code and would otherwise be exported without having been selected,
- the class of every resource at the other end of those statements, so that no link ends in a resource without one,
- with `provenance`, `<resource> <provenance> <query>`.

Values a row leaves unbound (an empty OPTIONAL) export nothing. A query with aggregates exports only what it projects.
**Blank nodes are not supported**: the description goes one step, which is complete only for data without blank
nodes; a blank node is neither followed nor given a class.

Set the integrations module's `order` to a negative number (for example `-10`) to make the query builder the first
screen of the view.

### Several links per result

`links` is a `|`-separated list of `Name=URL template` pairs with the placeholders `{view}` (current application
view), `{graph}` and `{resource}`. The first target is the link of the result itself, the others are shown as small
buttons next to it. The default is Explore plus a *BKE* button for the Business Knowledge Editor (encode the value in a
URL; use only the Explore part in views without BKE):

```text
links=Explore=/{view}/explore?graph={graph}&resource={resource}|BKE=/{view}/bke/new?graph={graph}&resourceIri={resource}
```

With *All graphs*, a link looks up a graph that contains the resource when it is clicked, because Explore and BKE need
a graph.

## Requirements and notes

- The page uses the Corporate Memory sign-in. Opened directly (not in the *Search* view) without an active knowledge
  graph session, it asks you to sign in to Corporate Memory first.
- Corporate Memory 26.2 or later (application views in packages), `cmemc` 26.2.3 or later to install.
- Everything the page needs is part of the package (works in closed networks), except the map background tiles
  (`tile.openstreetmap.org`). Icons declared with `foaf:depiction` are loaded from wherever their URL points to.
- Large stores: the first configuration of *All graphs* reads statistics over the whole store; each query stops after
  60 seconds with a message. Choose a graph to get a smaller, faster configuration.

## Credits

[Sparnatural](https://github.com/sparna-git/Sparnatural) is developed by [Sparna](https://sparna.fr/), mainly by
[Thomas Francart](https://github.com/tfrancart) and [Tarek Bouzelat](https://github.com/BouzelatTarek). This package
integrates it into Corporate Memory. The package version follows Sparnatural's version plus a package revision
(e.g. `14.1.0-1`).

## Third-party software

The project resources contain unmodified copies of:

| Component | Version | License |
|---|---|---|
| [Sparnatural](https://github.com/sparna-git/Sparnatural) | 14.2.0 | GNU LGPL-3.0 |
| [Sparnatural yasgui plugins](https://github.com/sparna-git/Sparnatural-yasgui-plugins) | as shipped with Sparnatural 14.2.0 | ISC |
| [@triply/yasgui](https://www.npmjs.com/package/@triply/yasgui) | 4.2.28 | MIT |
| [Font Awesome Free](https://fontawesome.com/) | 6.4.0 | Icons CC BY 4.0, fonts SIL OFL 1.1, code MIT |

Sparnatural is a library under the GNU Lesser General Public License 3.0. This package (Apache-2.0) uses it
unchanged, in its own files under `vendor/sparnatural/` with the license texts; you may replace these files with
another build of Sparnatural. The source code is available at
[github.com/sparna-git/Sparnatural/tree/14.2.0](https://github.com/sparna-git/Sparnatural/tree/14.2.0).
