# Lucene expression assist for the *Full text* criterion — design

Status: implemented (2026-12-11), see *Implementation notes* at the end. Builds on the *Full text (Lucene)* criterion and the Lucene type-ahead
(`src/lib/fulltext.js`, commit `fd33988`).

## Goal

Help users write the Lucene expression in *Text → Full text (Lucene)* while they type:

1. **Word completion** — complete the word under the cursor with words that really occur in the index, for the
   type of the line, in the chosen graph.
2. **Field aliases** — `label:`, `prefLabel:`, `notation:`, `comment:` … instead of the index's hashed field names.
3. **Live feedback** — number of matching resources of the line's type, or the syntax error with its position.
4. **Syntax hints** — `AND`, `OR`, `NOT`, `"phrase"`, `*`, `~`, `( )` as insertable chips.

Not in scope: a full Lucene parser in the browser, saved searches, and query suggestions across types.

## Validated facts (local CMEM, GraphDB 11.5.3, `cmembaseindex`, graph `isi/graph/vbs/` with 12.9 M triples)

| Question | Result |
|---|---|
| Matched words for a prefix query | `?e luc:snippets ?sn . ?sn luc:snippetText ?t` returns the matches marked as `<em>Sicherstellung</em>`, also for wildcard terms (`wa*` → `<em>Waffenbezug</em>`, `<em>Waffenrecht</em>`, `<em>Waffen</em>`) |
| Latency through `/dataplatform/proxy`, in the page | words from snippets (50 rows, joined with type and graph) **70 ms**; count within type and graph **16 ms**; `luc:totalHits` **14 ms** |
| Field-specific queries | work with the full hashed name: `I2VNZHKCCIGLTOZQA24SKQ9IO3PJLFFlabel:0e8ef*` finds the resource; the names differ per field and are not guessable |
| Field-name mapping | `inst:cmembaseindex luc:listOptionValues ?v` returns the connector definition (JSON) with `fieldName` → `propertyChain` for all 8 fields (`skos:notation`, `sh:name`, `skos:definition`, `rdfs:comment`, `rdfs:label`, `dct:title`, `dct:description`, `skos:prefLabel`) |
| Syntax errors | come back as HTTP 500 with `Cannot parse Lucene query [<expr>]: Encountered … at line 1, column N`; `fulltext.describeError()` already turns this into one sentence |
| Graph scoping | the index covers all graphs. Joining the found entity with `?e a <Type>` under `FROM <graph>` scopes the entities, but **snippet text can come from any graph** that has indexed statements about the same entity |
| Hook point | the criterion's value is entered in Sparnatural's `.search-widget` text input (`ki` widget, value taken on *Add* / Enter); the line's property is our config IRI `…/config/<Type>_fulltext` |

## Design

### UI

A small panel under the *Full text* input, opened while it has focus:

- **Words:** up to 10 words for the word under the cursor, shown as `Sicherstellung (264)`. Arrow keys plus Enter or
  Tab replace the partial word.
- **Fields:** when the current token ends with `:` or matches the start of an alias (`lab` → `label:`).
- **Status line:** `264 Sicherstellung match` or the syntax error from `describeError()` (debounced, 250 ms).
- **Chips:** `AND` `OR` `NOT` `"…"` `*` `~` insert at the cursor.

The panel is our own DOM, attached by a `MutationObserver` to the `.search-widget input` of lines whose property is
`*_fulltext`. This is the same approach as the existing number-input and link-chip workarounds, and it is just as
**markup-dependent**: check it after every Sparnatural upgrade.

### Queries (all through `exec`, so with the user's rights and the graph of the page)

```sparql
# words: the last token as prefix, the rest of the expression as context (AND), scoped to type and graph
SELECT DISTINCT ?t WHERE {
  ?s a inst:cmembaseindex ; luc:query "<context> AND <token>*" ; luc:entities ?e .
  ?e a <Type> ; luc:snippets ?sn . ?sn luc:snippetText ?t .
} LIMIT 50
# → extract the <em>…</em> words client-side, case-fold, count, take the top 10

# count / validation of the whole expression
SELECT (COUNT(?e) AS ?n) WHERE { ?s a inst:cmembaseindex ; luc:query "<expr>" ; luc:entities ?e . ?e a <Type> }
```

The field aliases come from `listOptionValues`, read once with `fulltext.detect()` and cached with the configuration:
alias = local name of the property (`label`, `prefLabel`, …). `rewriteQuery()` replaces `alias:` with the hashed name
before sending. Unknown aliases are left alone, so Lucene reports them.

### Module shape

`src/lib/fulltext.js` gets pure, tested functions: `tokenAtCursor(expr, pos)`, `contextQuery(expr, pos)`,
`wordsFromSnippets(json)`, `fieldAliases(optionJson)`, `applyAliases(expr, aliases)`. The DOM part lives in
`sparnatural-app.js` (glue only), like the other workarounds.

## Security and escaping

- Snippet text is data. Render the words with `textContent` only. Never insert the snippet HTML: it is raw
  literal text from any graph, with GraphDB's `<em>` around it.
- **Leak check:** words are extracted from snippets of entities that are typed in the chosen graph, but the
  snippet may quote a label from another graph that the user can read. The user's read rights still apply,
  since everything runs through the proxy as that user. Show only the extracted words, never whole snippets.
- Expressions go into a SPARQL literal through `sparql.stringLiteral()`. The context/token split must not
  produce an unbalanced `"`. If it would, skip word completion and only count.

## Open checks before implementation

1. **Non-admin user:** run the connector queries, including `luc:snippets` and `listOptionValues`, as a
   restricted user. The `userab` connection on the local instance could not get a token.
2. **Index-name variants:** CMEM's index configuration can change the field list; aliases must be read, never
   hard-coded.
3. **Sparnatural input lifecycle:** the widget takes the value on *Add* / Enter. Make sure that choosing a
   suggestion with Enter doesn't also submit the value. This needs a test against the pinned markup.

## Tests

- Unit tests for the pure functions, using recorded `listOptionValues` and snippet JSON fixtures.
- Browser check on `isi/graph/vbs/`:
  - word completion for `sicher` gives *Sicherstellung*;
  - `label:0e8ef*` finds the weapon;
  - `glock AND (` shows the error position;
  - the count matches the result count after *Run*.

## Effort

Pure functions and tests: about half a day. Panel, keyboard handling and markup hook: one day. Browser checks
and docs: half a day.

## Implementation notes (2026-12-11)

Built as designed, verified in the browser on `isi/graph/vbs/`: `sicherst` offers *Sicherstellung*, choosing it with ↓ and
Enter gives "264 Sicherstellung match" (all seizures) without adding the value, `lab` offers `label:`, `label:0437af`
offers `0437AF702C`, `label:0437*` counts 1 and the search returns that one seizure, `glock AND (` reports the error.
Where it differs from the design above:

- **Context query:** the typed word becomes a prefix term *in place* (`glock OR wal` → `glock OR wal*`), not
  `<context> AND <token>*`, so the user's operators keep their meaning. If that does not parse yet (`2024 AND (sicher`),
  the word alone is asked.
- **No count per word:** the snippet sample (50 rows) only gives an order, not real counts, and exact counts would need
  one query per word. Words are shown by frequency in the sample; the status line counts the whole expression.
- **Local syntax check:** an open `"` or `(` is reported at once, without a query (GraphDB's message for an open
  phrase is cryptic, and every invalid expression is an HTTP 500 in the console).
- **Unknown aliases** are not reported by Lucene, as assumed above: an unknown field simply finds nothing (count 0).
- **Hook:** event delegation on the builder (`focusin`, `input`, `keydown`) instead of a `MutationObserver`; the line's
  type comes from `config.typesByLabel()`, cached with the configuration together with the field aliases.
- **Enter:** Sparnatural's search widget takes its value only through *Add*, so Enter on a suggestion cannot submit it
  (open check 3). Open check 1 (non-admin user) is still open.
