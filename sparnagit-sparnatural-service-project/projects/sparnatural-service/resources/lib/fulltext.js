/*
 * Full-text search with a GraphDB Lucene connector (CMEM maintains `cmembaseindex` over label-like properties).
 *
 * - Every type gets a "Full text" criterion: a pseudo-property with the path ^luc:entities, which Sparnatural turns into
 *   the connector join `?entity ^luc:entities ?search`. Its search widget yields FILTER(REGEX(STR(?search), "…", "i")),
 *   which rewriteQuery() replaces with `?search a inst:<index> ; luc:query "…"`: the text is a Lucene expression.
 * - Autocomplete widgets use autocompleteTemplate(). Sparnatural inserts the typed text raw as $key, then parses and
 *   regenerates the query (comments are lost, the text ends up as a "…" literal); prepareWidgetQuery() turns that
 *   literal into a safe prefix query before it is sent.
 * Runs in the browser (window.CmemSparnatural.fulltext) and in node (module.exports).
 */
(function (root, factory) {
  const sparql = typeof module === 'object' && module.exports ? require('./sparql.js') : root.CmemSparnatural.sparql;
  const api = factory(sparql);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.CmemSparnatural = root.CmemSparnatural || {}).fulltext = api;
})(typeof self !== 'undefined' ? self : this, function (sparql) {
  'use strict';

  const LUC = 'http://www.ontotext.com/connectors/lucene#';
  const INSTANCE = 'http://www.ontotext.com/connectors/lucene/instance#';
  const DEFAULT_INDEX = 'cmembaseindex';
  const PATH = LUC + 'entities';
  const LABEL_PATHS = ['http://www.w3.org/2000/01/rdf-schema#label', 'http://www.w3.org/2004/02/skos/core#prefLabel'];
  const LIT = '"((?:[^"\\\\\\n]|\\\\.)*)"'; // a SPARQL "…" literal as generated, capturing its escaped content
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const indexIri = (name) => INSTANCE + name;

  function detectQuery() {
    return `SELECT ?name WHERE { ?connector <${LUC}listConnectors> ?name }`;
  }
  function parseDetect(json, name) {
    return sparql.rows(json).some((r) => r.name && r.name.value === name);
  }
  /** true when the store has a Lucene connector of that name; any failure (other stores) means no. */
  async function detect(exec, name) {
    try { return parseDetect(await exec(detectQuery()), name); } catch (e) { return false; }
  }

  /** Replaces the REGEX filter of each full-text criterion with the Lucene query on the index. */
  function rewriteQuery(query, name) {
    const text = String(query || '');
    if (!name) return text;
    const vars = [...text.matchAll(new RegExp(`\\^<${reEsc(PATH)}>\\s+\\?([A-Za-z0-9_]+)`, 'g'))].map((m) => m[1]);
    let out = text;
    for (const v of new Set(vars)) {
      const one = `\\(?REGEX\\(STR\\(\\?${v}\\), ${LIT}, "i"\\)\\)?`;
      out = out.replace(new RegExp(`FILTER\\((${one}(?:\\s*\\|\\|\\s*${one})*)\\)`, 'g'), (whole, body) => {
        const values = [...body.matchAll(new RegExp(LIT, 'g'))].map((m) => m[1]).filter((s, i) => i % 2 === 0); // value, "i", value, "i"…
        const lucene = values.length === 1 ? values[0] : values.map((s) => `(${s})`).join(' OR ');
        return `?${v} a ${sparql.iriRef(indexIri(name))} ; <${LUC}query> "${lucene}" .`;
      });
    }
    return out;
  }

  /** The words of the typed text as prefix terms (the index splits at non-letters too); null without words. */
  function prefixQuery(input) {
    const words = String(input || '').match(/[\p{L}\p{N}]+/gu);
    return words ? words.map((w) => w + '*').join(' AND ') : null;
  }

  /** Sparnatural autocomplete template ($this … $lang are Sparnatural's placeholders), ranked by Lucene score. */
  function autocompleteTemplate(name) {
    return `SELECT DISTINCT ?uri ?label
WHERE {
  ?cmemFulltext a ${sparql.iriRef(indexIri(name))} ; <${LUC}entities> ?uri .
  ?cmemFulltext <${LUC}query> '''$key''' .
  ?uri <${LUC}score> ?cmemScore .
  $this $type $domain .
  $this $property ?uri .
  ?uri $type $range .
  ?uri ${LABEL_PATHS.map((p) => `<${p}>`).join('|')} ?label .
  FILTER(isIRI(?uri))
  FILTER(lang(?label) = '' || lang(?label) = $lang)
}
ORDER BY DESC(?cmemScore) UCASE(STR(?label))
LIMIT 15
`;
  }

  /** Widget queries of autocompleteTemplate(): the typed text as safe prefix query; null when it has no words (nothing
   * to ask). Other queries pass unchanged. */
  function prepareWidgetQuery(query) {
    const text = String(query);
    const re = new RegExp(`(<${reEsc(LUC)}query>\\s+)${LIT}`);
    const m = text.match(re);
    if (!m) return text;
    const q = prefixQuery(m[2].replace(/\\(.)/g, '$1'));
    return q ? text.replace(re, (whole, head) => head + sparql.stringLiteral(q)) : null;
  }

  /** One sentence for a Lucene syntax error reported by GraphDB (the message arrives JSON-escaped); null otherwise. */
  function describeError(message) {
    const m = String(message || '').match(/Cannot parse Lucene query \[(.*?)\]: (.*?)(?:\\n|\n|$)/);
    if (!m) return null;
    const un = (s) => s.replace(/\\(["\\])/g, '$1');
    return `The full-text expression "${un(m[1])}" is not valid Lucene syntax: ${un(m[2])}`;
  }

  return { describeError, LUC, DEFAULT_INDEX, PATH, indexIri, detectQuery, parseDetect, detect, rewriteQuery, prefixQuery, autocompleteTemplate, prepareWidgetQuery };
});
