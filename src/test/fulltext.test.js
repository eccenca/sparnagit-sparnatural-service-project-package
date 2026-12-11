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
