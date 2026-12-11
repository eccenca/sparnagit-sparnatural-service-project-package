/*
 * Full-text search with a GraphDB Lucene connector (CMEM maintains `cmembaseindex` over label-like properties).
 *
 * - Every type gets a "Full text" criterion: a pseudo-property with the path ^luc:entities, which Sparnatural turns into
 *   the connector join `?entity ^luc:entities ?search`. Its search widget yields FILTER(REGEX(STR(?search), "…", "i")),
 *   which rewriteQuery() replaces with `?search a inst:<index> ; luc:query "…"`: the text is a Lucene expression.
 * - Autocomplete widgets use autocompleteTemplate(). Sparnatural inserts the typed text raw as $key, then parses and
 *   regenerates the query (comments are lost, the text ends up as a "…" literal); prepareWidgetQuery() turns that
 *   literal into a safe prefix query before it is sent.
 * - Expression assist (word completion, field aliases, hit count) for the criterion's input: the pure parts are here,
 *   the panel is DOM glue in sparnatural-app.js. Field aliases (label:, prefLabel:, …) stand for the connector's hashed
 *   field names, read from its definition (fieldsQuery) and replaced by applyAliases / rewriteQuery.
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

  const LABEL = 'Full text (Lucene)';
  const WORD = /[\p{L}\p{N}_]/u;
  const MIN_PREFIX = 2;
  const MAX_WORDS = 10;
  const SNIPPET_ROWS = 50;
  const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  const unescapeLiteral = (s) => s.replace(/\\(.)/g, (m, c) => ESCAPES[c] || c);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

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
  function rewriteQuery(query, name, fields) {
    const text = String(query || '');
    if (!name) return text;
    const vars = [...text.matchAll(new RegExp(`\\^<${reEsc(PATH)}>\\s+\\?([A-Za-z0-9_]+)`, 'g'))].map((m) => m[1]);
    let out = text;
    for (const v of new Set(vars)) {
      const one = `\\(?REGEX\\(STR\\(\\?${v}\\), ${LIT}, "i"\\)\\)?`;
      out = out.replace(new RegExp(`FILTER\\((${one}(?:\\s*\\|\\|\\s*${one})*)\\)`, 'g'), (whole, body) => {
        const values = [...body.matchAll(new RegExp(LIT, 'g'))].map((m) => unescapeLiteral(m[1])).filter((s, i) => i % 2 === 0); // value, "i", value, "i"…
        const lucene = applyAliases(values.length === 1 ? values[0] : values.map((s) => `(${s})`).join(' OR '), fields);
        return `?${v} a ${sparql.iriRef(indexIri(name))} ; <${LUC}query> ${sparql.stringLiteral(lucene)} .`;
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

  // ---- expression assist ----

  function fieldsQuery(name) {
    return `SELECT ?v WHERE { ${sparql.iriRef(indexIri(name))} <${LUC}listOptionValues> ?v }`;
  }

  /** alias (local name of the field's property) -> field name, from the connector definition; ambiguous names dropped. */
  function parseFields(json) {
    const row = sparql.rows(json).find((r) => r.v);
    let def;
    try { def = JSON.parse(row ? row.v.value : ''); } catch (e) { return {}; }
    const byAlias = new Map();
    for (const f of (def && def.fields) || []) {
      const chain = f.propertyChain || [];
      const m = String(chain[chain.length - 1] || '').match(/([A-Za-z][A-Za-z0-9_]*)$/);
      if (!m || !f.fieldName) continue;
      byAlias.set(m[1], byAlias.has(m[1]) ? null : f.fieldName);
    }
    const out = {};
    for (const [alias, field] of byAlias) if (field) out[alias] = field;
    return out;
  }

  /** `alias:` at the start of a term (outside phrases) becomes the connector's field name. */
  function applyAliases(expr, fields) {
    const s = String(expr);
    if (!fields) return s;
    let out = '';
    let inPhrase = false;
    for (let i = 0; i < s.length;) {
      const ch = s[i];
      if (ch === '\\') { out += s.slice(i, i + 2); i += 2; continue; }
      if (ch === '"') { inPhrase = !inPhrase; out += ch; i++; continue; }
      if (!inPhrase && (i === 0 || /[\s(+\-!]/.test(s[i - 1]))) {
        const m = /^([A-Za-z][A-Za-z0-9_]*):/.exec(s.slice(i));
        if (m && own(fields, m[1])) { out += fields[m[1]] + ':'; i += m[0].length; continue; }
      }
      out += ch;
      i++;
    }
    return out;
  }

  /** Number of unescaped double quotes in s. */
  function quotes(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\') i++;
      else if (s[i] === '"') n++;
    }
    return n;
  }

  /** The errors a user makes while typing, found locally: an open phrase, unbalanced parentheses. null when none. */
  function localSyntaxError(expr) {
    const s = String(expr);
    let depth = 0;
    let inPhrase = false;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\') i++;
      else if (s[i] === '"') inPhrase = !inPhrase;
      else if (!inPhrase && s[i] === '(') depth++;
      else if (!inPhrase && s[i] === ')' && --depth < 0) return 'A ) has no matching (.';
    }
    if (inPhrase) return 'Close the phrase: a " is missing.';
    return depth > 0 ? 'Close the group: a ) is missing.' : null;
  }

  /** The word under the cursor: its bounds, the typed part before the cursor, its field (alias:) and phrase state. */
  function tokenAtCursor(expr, pos) {
    const s = String(expr);
    let start = pos;
    let end = pos;
    while (start > 0 && WORD.test(s[start - 1])) start--;
    while (end < s.length && WORD.test(s[end])) end++;
    if (start === end) return null;
    const fm = s[start - 1] === ':' ? s.slice(0, start - 1).match(/(?:^|[\s(+\-!])([A-Za-z][A-Za-z0-9_]*)$/) : null;
    return { start, end, prefix: s.slice(start, pos), field: fm ? fm[1] : null, inPhrase: quotes(s.slice(0, start)) % 2 === 1 };
  }

  /** Lucene query for word completion: the typed prefix as prefix term in place, so the rest of the expression still
   * applies; the prefix alone as fallback (and in phrases or with unbalanced quotes). null when too short. */
  function contextQuery(expr, pos) {
    const s = String(expr);
    const t = tokenAtCursor(s, pos);
    if (!t || [...t.prefix].length < MIN_PREFIX) return null;
    const fallback = (t.field ? t.field + ':' : '') + t.prefix + '*';
    const query = t.inPhrase || quotes(s) % 2 === 1 ? fallback : s.slice(0, t.start) + t.prefix + '*' + s.slice(t.end);
    return { query, fallback, prefix: t.prefix };
  }

  function typesPattern(classIris) {
    return classIris && classIris.length
      ? `VALUES ?type { ${classIris.map(sparql.iriRef).join(' ')} }\n  ?e a ?type`
      : '?e a ?type';
  }
  function indexPattern(name, lucene) {
    return `?s a ${sparql.iriRef(indexIri(name))} ; <${LUC}query> ${sparql.stringLiteral(lucene)} ; <${LUC}entities> ?e .`;
  }

  /** Highlighted snippets of the matching entities of the types (in the page graph, through the executor). */
  function wordsQuery(name, lucene, classIris) {
    return `SELECT ?t WHERE {
  ${indexPattern(name, lucene)}
  ${typesPattern(classIris)} ; <${LUC}snippets> ?sn . ?sn <${LUC}snippetText> ?t .
} LIMIT ${SNIPPET_ROWS}`;
  }

  function countQuery(name, lucene, classIris) {
    return `SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE {
  ${indexPattern(name, lucene)}
  ${typesPattern(classIris)} .
}`;
  }

  function parseCount(json) {
    const r = sparql.rows(json)[0];
    return r && r.n ? Number(r.n.value) || 0 : 0;
  }

  /** Words GraphDB marked with <em> that start with the prefix: case-folded, the most frequent spelling, by frequency. */
  function wordsFromSnippets(json, prefix) {
    const p = String(prefix || '').toLowerCase();
    const words = new Map();
    for (const r of sparql.rows(json)) {
      for (const m of String((r.t && r.t.value) || '').matchAll(/<em>([^<]*)<\/em>/g)) {
        const word = m[1].trim();
        const key = word.toLowerCase();
        if (!word || !key.startsWith(p)) continue;
        let w = words.get(key);
        if (!w) words.set(key, (w = { n: 0, forms: new Map() }));
        w.n++;
        w.forms.set(word, (w.forms.get(word) || 0) + 1);
      }
    }
    return [...words.values()]
      .map((w) => ({ word: [...w.forms].reduce((a, b) => (b[1] > a[1] ? b : a))[0], n: w.n }))
      .sort((a, b) => b.n - a.n)
      .slice(0, MAX_WORDS);
  }

  /** `alias:` suggestions for a typed word without field. */
  function fieldSuggestions(token, fields) {
    if (!token || token.field || !token.prefix) return [];
    const p = token.prefix.toLowerCase();
    return Object.keys(fields || {}).filter((a) => a.toLowerCase().startsWith(p)).map((a) => a + ':');
  }

  /** Replaces the word under the cursor (not its field) with the chosen word. */
  function applyWord(expr, pos, word) {
    const s = String(expr);
    const t = tokenAtCursor(s, pos);
    if (!t) return { value: s, cursor: pos };
    return { value: s.slice(0, t.start) + word + s.slice(t.end), cursor: t.start + word.length };
  }

  /** Inserts an operator chip: AND/OR/NOT as words, quotes and parentheses around the selection, others at the cursor. */
  function insertOperator(expr, start, end, op) {
    const s = String(expr);
    const before = s.slice(0, start);
    const sel = s.slice(start, end);
    const after = s.slice(end);
    const pair = { '"': ['"', '"'], '(': ['(', ')'] }[op];
    if (pair) {
      return sel
        ? { value: before + pair[0] + sel + pair[1] + after, cursor: end + 2 }
        : { value: before + pair[0] + pair[1] + after, cursor: start + 1 };
    }
    if (/^(AND|OR|NOT)$/.test(op)) {
      const text = (before && !/\s$/.test(before) ? ' ' : '') + op + ' ';
      return { value: before + text + after, cursor: start + text.length };
    }
    return { value: before + op + after, cursor: start + op.length };
  }

  return { LABEL, localSyntaxError, fieldsQuery, parseFields, applyAliases, tokenAtCursor, contextQuery, wordsQuery, countQuery, parseCount,
    wordsFromSnippets, fieldSuggestions, applyWord, insertOperator, describeError, LUC, DEFAULT_INDEX, PATH, indexIri, detectQuery, parseDetect, detect, rewriteQuery, prefixQuery, autocompleteTemplate, prepareWidgetQuery };
});
