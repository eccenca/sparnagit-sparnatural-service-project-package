'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ft = require('../lib/fulltext.js');

const LUC = 'http://www.ontotext.com/connectors/lucene#';
const IDX = '<http://www.ontotext.com/connectors/lucene/instance#cmembaseindex>';

test('indexIri and the pseudo-property path (the connector join, used inverse)', () => {
  assert.equal(ft.indexIri('cmembaseindex'), 'http://www.ontotext.com/connectors/lucene/instance#cmembaseindex');
  assert.equal(ft.PATH, LUC + 'entities');
});

test('parseDetect: the index is there only when GraphDB lists a connector of that name', () => {
  const json = { results: { bindings: [{ name: { type: 'literal', value: 'cmembaseindex' } }, { name: { type: 'literal', value: 'other' } }] } };
  assert.equal(ft.parseDetect(json, 'cmembaseindex'), true);
  assert.equal(ft.parseDetect(json, 'missing'), false);
  assert.equal(ft.parseDetect({ results: { bindings: [] } }, 'cmembaseindex'), false);
  assert.equal(ft.parseDetect(null, 'cmembaseindex'), false);
  assert.match(ft.detectQuery(), /listConnectors/);
});

// as Sparnatural generates it: the pseudo-property inside a predicate-object list, the search widget as REGEX filter
const generated = (filter) => `SELECT DISTINCT ?Waffe ?Waffe_label WHERE {
  ?Waffe <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://x/Waffe>;
    <http://www.w3.org/2000/01/rdf-schema#label> ?Waffe_label;
    ^<${LUC}entities> ?Text_2.
  ${filter}
  FILTER(REGEX(STR(?Waffe_label), "SN", "i"))
}
LIMIT 1000`;

test('rewriteQuery: the full-text REGEX becomes a Lucene query on the index, other filters stay', () => {
  const out = ft.rewriteQuery(generated('FILTER(REGEX(STR(?Text_2), "glock AND \\"17 L\\"", "i"))'), 'cmembaseindex');
  assert.match(out, new RegExp(`\\?Text_2 a ${IDX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ; <${LUC}query> "glock AND \\\\"17 L\\\\"" \\.`));
  assert.doesNotMatch(out, /REGEX\(STR\(\?Text_2\)/);
  assert.match(out, /FILTER\(REGEX\(STR\(\?Waffe_label\), "SN", "i"\)\)/);
  assert.match(out, new RegExp(`\\^<${LUC}entities> \\?Text_2\\.`));
});

test('rewriteQuery: several values of one criterion are OR-ed in Lucene', () => {
  const out = ft.rewriteQuery(generated('FILTER((REGEX(STR(?Text_2), "glock", "i")) || (REGEX(STR(?Text_2), "walther*", "i")))'), 'cmembaseindex');
  assert.match(out, /<http:\/\/www\.ontotext\.com\/connectors\/lucene#query> "\(glock\) OR \(walther\*\)" \./);
  assert.doesNotMatch(out, /REGEX\(STR\(\?Text_2\)/);
});

test('rewriteQuery leaves queries without the full-text criterion and "Any" (no value) unchanged', () => {
  const plain = 'SELECT ?a WHERE { ?a <http://x/p> ?b . FILTER(REGEX(STR(?b), "x", "i")) }';
  assert.equal(ft.rewriteQuery(plain, 'cmembaseindex'), plain);
  const any = generated('');
  assert.equal(ft.rewriteQuery(any, 'cmembaseindex'), any);
  assert.equal(ft.rewriteQuery('', 'cmembaseindex'), '');
});

test('prefixQuery: words of the typed text as Lucene prefix terms, everything else dropped', () => {
  assert.equal(ft.prefixQuery('glo'), 'glo*');
  assert.equal(ft.prefixQuery('Waffe SN-0E8EF'), 'Waffe* AND SN* AND 0E8EF*'); // the index splits at "-" as well
  assert.equal(ft.prefixQuery('"(Müller:+ \\'), 'Müller*');
  assert.equal(ft.prefixQuery('  '), null);
  assert.equal(ft.prefixQuery('*?~'), null);
});

test('autocompleteTemplate: Sparnatural placeholders, the typed text in a long literal (a " still parses)', () => {
  const t = ft.autocompleteTemplate('cmembaseindex');
  for (const ph of ['$this $type $domain', '$this $property ?uri', '?uri $type $range', '$lang']) assert.ok(t.includes(ph), ph);
  assert.ok(t.includes(IDX));
  assert.ok(t.includes(`<${LUC}query> '''$key''' .`));
  assert.match(t, /SELECT DISTINCT \?uri \?label/);
});

// as it reaches our sparqlHandler: Sparnatural parsed and regenerated the template, the typed text is a "…" literal
const widgetQuery = (lit) => `SELECT DISTINCT ?uri ?label WHERE {
  ?cmemFulltext rdf:type ${IDX};
    <${LUC}entities> ?uri;
    <${LUC}query> ${lit}.
  ?uri <${LUC}score> ?cmemScore.
}
LIMIT 15`;

test('prepareWidgetQuery: the typed text becomes a safe Lucene prefix query; without words there is nothing to ask', () => {
  assert.ok(ft.prepareWidgetQuery(widgetQuery('"wa\\"ff) SN-1"')).includes(`<${LUC}query> "wa* AND ff* AND SN* AND 1*".`));
  assert.ok(ft.prepareWidgetQuery(widgetQuery('"sicher"')).includes(`<${LUC}query> "sicher*".`));
  assert.equal(ft.prepareWidgetQuery(widgetQuery('"\\"(\\\\"')), null);
  const other = 'SELECT ?x WHERE { ?x ?p "a\\"b" }';
  assert.equal(ft.prepareWidgetQuery(other), other);
});

test('describeError: a Lucene syntax error becomes one readable sentence, other errors stay null', () => {
  const msg = 'HTTP 500: {"detail":"Server responded with Status 500; reason: Query evaluation error: com.ontotext.trree.sdk.InternalServerErrorException: Cannot parse Lucene query [glock AND (]: Encountered \\"<EOF>\\" at line 1, column 11.\\nWas expecting one of:\\n    <NOT> ...';
  assert.equal(ft.describeError(msg), 'The full-text expression "glock AND (" is not valid Lucene syntax: Encountered "<EOF>" at line 1, column 11.');
  assert.equal(ft.describeError('HTTP 500: something else'), null);
  assert.equal(ft.describeError(undefined), null);
});

// ---- Lucene expression assist (docs/superpowers/specs/2026-12-11-lucene-expression-assist-design.md) ----
const fs = require('node:fs');
const path = require('node:path');
const options = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'lucene-options.json'), 'utf8'));
const FIELDS = ft.parseFields(options);

test('LABEL: the criterion label, shared with config.js and used to find full-text lines in the page', () => {
  assert.equal(ft.LABEL, 'Full text (Lucene)');
});

test('fieldsQuery / parseFields: the connector definition gives one alias per field, the property local name', () => {
  assert.match(ft.fieldsQuery('cmembaseindex'), new RegExp(`${IDX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} <${LUC}listOptionValues> \\?v`));
  assert.equal(FIELDS.label, 'I2VNZHKCCIGLTOZQA24SKQ9IO3PJLFFlabel');
  assert.equal(FIELDS.prefLabel, 'O2PXM90PRR7BF3OCNPEPZVXLEI3H7FOprefLabel');
  assert.equal(FIELDS.title, '6O57CA6FLRBE4RMOL93ZHQ040IJRK29title');
  assert.deepEqual(Object.keys(FIELDS).sort(), ['comment', 'definition', 'description', 'label', 'name', 'notation', 'prefLabel', 'title']);
  assert.deepEqual(ft.parseFields({ results: { bindings: [] } }), {});
  assert.deepEqual(ft.parseFields({ results: { bindings: [{ v: { value: 'not json' } }] } }), {});
});

test('parseFields: two fields with the same local name get no alias (ambiguous)', () => {
  const def = { fields: [
    { fieldName: 'A1label', propertyChain: ['http://a/label'] },
    { fieldName: 'B2label', propertyChain: ['http://b#label'] },
    { fieldName: 'C3title', propertyChain: ['http://c/x', 'http://c/title'] },
  ] };
  assert.deepEqual(ft.parseFields({ results: { bindings: [{ v: { value: JSON.stringify(def) } }] } }), { title: 'C3title' });
});

test('applyAliases: alias: at a term start becomes the field name; phrases, unknown names and words stay', () => {
  assert.equal(ft.applyAliases('label:0e8ef* AND waffe', FIELDS), 'I2VNZHKCCIGLTOZQA24SKQ9IO3PJLFFlabel:0e8ef* AND waffe');
  assert.equal(ft.applyAliases('(title:a OR -prefLabel:"b c")', FIELDS),
    '(6O57CA6FLRBE4RMOL93ZHQ040IJRK29title:a OR -O2PXM90PRR7BF3OCNPEPZVXLEI3H7FOprefLabel:"b c")');
  assert.equal(ft.applyAliases('"label: x" foo:bar mylabel:x', FIELDS), '"label: x" foo:bar mylabel:x');
  assert.equal(ft.applyAliases('label:x', {}), 'label:x');
  assert.equal(ft.applyAliases('label:x', null), 'label:x');
});

test('rewriteQuery: field aliases in the criterion are replaced, the literal stays valid SPARQL', () => {
  const q = 'SELECT ?W WHERE {\n  ?W ^<' + LUC + 'entities> ?T.\n  FILTER(REGEX(STR(?T), "label:\\"Waffe SN\\" OR notation:x*", "i"))\n}';
  const out = ft.rewriteQuery(q, 'cmembaseindex', FIELDS);
  assert.ok(out.includes(`<${LUC}query> "I2VNZHKCCIGLTOZQA24SKQ9IO3PJLFFlabel:\\"Waffe SN\\" OR HK1S2D6HCTOGLKF3QFQ67YJ3XAWE0TInotation:x*" .`), out);
});

test('tokenAtCursor: the word under the cursor, its typed prefix and field, and whether it is in a phrase', () => {
  assert.deepEqual(ft.tokenAtCursor('glock AND wal', 13), { start: 10, end: 13, prefix: 'wal', field: null, inPhrase: false });
  assert.deepEqual(ft.tokenAtCursor('glock AND walther', 12), { start: 10, end: 17, prefix: 'wa', field: null, inPhrase: false });
  assert.deepEqual(ft.tokenAtCursor('label:0e8', 9), { start: 6, end: 9, prefix: '0e8', field: 'label', inPhrase: false });
  assert.deepEqual(ft.tokenAtCursor('"waffe sn', 9), { start: 7, end: 9, prefix: 'sn', field: null, inPhrase: true });
  assert.deepEqual(ft.tokenAtCursor('Sicherstellüng', 14).prefix, 'Sicherstellüng');
  assert.equal(ft.tokenAtCursor('glock ', 6), null);
  assert.equal(ft.tokenAtCursor('', 0), null);
});

test('contextQuery: the token as prefix in place (keeps the expression), and the token alone as fallback', () => {
  assert.deepEqual(ft.contextQuery('glock OR wal', 12), { query: 'glock OR wal*', fallback: 'wal*', prefix: 'wal' });
  assert.deepEqual(ft.contextQuery('label:0e AND x', 8), { query: 'label:0e* AND x', fallback: 'label:0e*', prefix: '0e' });
  // in a phrase or with unbalanced quotes: the token alone
  assert.deepEqual(ft.contextQuery('"waffe sn', 9), { query: 'sn*', fallback: 'sn*', prefix: 'sn' });
  assert.equal(ft.contextQuery('glock w', 7), null, 'shorter than 2 characters');
  assert.equal(ft.contextQuery('glock ', 6), null);
});

test('wordsQuery / countQuery: Lucene query on the index, entities of the given types, in the page graph', () => {
  const w = ft.wordsQuery('cmembaseindex', 'sicher* AND "a\\"b"', ['http://x/A', 'http://x/B']);
  assert.ok(w.includes(`${IDX} ; <${LUC}query> "sicher* AND \\"a\\\\\\"b\\"" ; <${LUC}entities> ?e .`), w);
  assert.match(w, /VALUES \?type \{ <http:\/\/x\/A> <http:\/\/x\/B> \}/);
  assert.match(w, /\?e a \?type ; <http:\/\/www\.ontotext\.com\/connectors\/lucene#snippets> \?sn \. \?sn <http:\/\/www\.ontotext\.com\/connectors\/lucene#snippetText> \?t/);
  assert.match(w, /LIMIT 50/);
  const c = ft.countQuery('cmembaseindex', 'glock', ['http://x/A']);
  assert.match(c, /SELECT \(COUNT\(DISTINCT \?e\) AS \?n\)/);
  assert.match(c, /"glock"/);
  assert.equal(ft.parseCount({ results: { bindings: [{ n: { value: '264' } }] } }), 264);
  assert.equal(ft.parseCount({ results: { bindings: [] } }), 0);
});

test('wordsFromSnippets: the highlighted words with the typed prefix, case-folded, most frequent first, at most 10', () => {
  const rows = (texts) => ({ results: { bindings: texts.map((t) => ({ t: { value: t } })) } });
  const json = rows([
    '<em>Sicherstellung</em> SN-C21D71AB70 am 2026-07-15',
    '<em>Sicherstellung</em> SN-50E78522C2',
    '<em>sichergestellte</em> Waffe <em>Glock</em>',
    '<em>SICHERSTELLUNG</em>: <em>Sicherheit</em>',
    'no mark <b>here</b>',
  ]);
  assert.deepEqual(ft.wordsFromSnippets(json, 'sicher'), [
    { word: 'Sicherstellung', n: 3 }, { word: 'sichergestellte', n: 1 }, { word: 'Sicherheit', n: 1 },
  ]);
  assert.deepEqual(ft.wordsFromSnippets(json, 'SICHERST'), [{ word: 'Sicherstellung', n: 3 }]);
  const many = rows(Array.from({ length: 30 }, (_, i) => `<em>wa${i}</em>`));
  assert.equal(ft.wordsFromSnippets(many, 'wa').length, 10);
});

test('fieldSuggestions: aliases starting with the typed prefix, only for a token without field', () => {
  assert.deepEqual(ft.fieldSuggestions({ prefix: 'lab', field: null }, FIELDS), ['label:']);
  assert.deepEqual(ft.fieldSuggestions({ prefix: 'Pref', field: null }, FIELDS), ['prefLabel:']);
  assert.deepEqual(ft.fieldSuggestions({ prefix: 'lab', field: 'title' }, FIELDS), []);
  assert.deepEqual(ft.fieldSuggestions(null, FIELDS), []);
});

test('applyWord: replaces the whole token under the cursor, keeps its field, cursor after the word', () => {
  assert.deepEqual(ft.applyWord('glock AND wal x', 13, 'walther'), { value: 'glock AND walther x', cursor: 17 });
  assert.deepEqual(ft.applyWord('label:0e8', 9, '0e8ef4621d'), { value: 'label:0e8ef4621d', cursor: 16 });
  assert.deepEqual(ft.applyWord('lab', 3, 'label:'), { value: 'label:', cursor: 6 });
  assert.deepEqual(ft.applyWord('glock ', 6, 'x'), { value: 'glock ', cursor: 6 });
});

test('insertOperator: operators with spaces, quotes and parentheses around the selection, suffixes at the cursor', () => {
  assert.deepEqual(ft.insertOperator('glock', 5, 5, 'AND'), { value: 'glock AND ', cursor: 10 });
  assert.deepEqual(ft.insertOperator('glock ', 6, 6, 'NOT'), { value: 'glock NOT ', cursor: 10 });
  assert.deepEqual(ft.insertOperator('a b', 0, 3, '"'), { value: '"a b"', cursor: 5 });
  assert.deepEqual(ft.insertOperator('x ', 2, 2, '"'), { value: 'x ""', cursor: 3 });
  assert.deepEqual(ft.insertOperator('a OR b', 0, 6, '('), { value: '(a OR b)', cursor: 8 });
  assert.deepEqual(ft.insertOperator('walt', 4, 4, '*'), { value: 'walt*', cursor: 5 });
  assert.deepEqual(ft.insertOperator('mueller', 7, 7, '~'), { value: 'mueller~', cursor: 8 });
});

test('contextQuery: adjacent and escaped quotes are counted right ("" is balanced, \\" is no quote)', () => {
  assert.equal(ft.contextQuery('"" wal', 6).query, '"" wal*');
  assert.equal(ft.contextQuery('"a \\" b" wal', 12).query, '"a \\" b" wal*');
  assert.equal(ft.tokenAtCursor('"x" "y" wal', 11).inPhrase, false);
});

test('localSyntaxError: open quotes and unbalanced parentheses are reported without asking the server', () => {
  assert.equal(ft.localSyntaxError('"am 2024-12'), 'Close the phrase: a " is missing.');
  assert.equal(ft.localSyntaxError('a AND (b OR (c)'), 'Close the group: a ) is missing.');
  assert.equal(ft.localSyntaxError('a) OR (b'), 'A ) has no matching (.');
  assert.equal(ft.localSyntaxError('"(" AND x'), null, 'parentheses in a phrase do not count');
  assert.equal(ft.localSyntaxError('a\\( AND b'), null, 'escaped parenthesis');
  assert.equal(ft.localSyntaxError('glock AND (17 OR "x y")'), null);
  assert.equal(ft.localSyntaxError(''), null);
});
