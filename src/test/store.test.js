'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../lib/store.js');

const SELECT = `PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT DISTINCT ?Person_1 ?Fall_2 ?Person_1_label WHERE {
  ?Person_1 rdf:type <http://ex/Person>.
  ?Person_1 <http://ex/beteiligtAn> ?Fall_2.
  ?Fall_2 rdf:type <http://ex/Fall>.
  OPTIONAL { ?Person_1 rdfs:label ?Person_1_label. }
}
LIMIT 1000`;

// ---- parameters --------------------------------------------------------------------------------

test('store parameters are off without store and target', () => {
  assert.equal(store.readStoreParams(new URLSearchParams('')), null);
  assert.equal(store.readStoreParams(new URLSearchParams('store=http://t/upd')), null);
});

test('store parameters are read and validated', () => {
  const p = store.readStoreParams(new URLSearchParams('store=http://t/upd&target=http://g/&resource=http://g/q/1&json=http://v/json&provenance=http://v/aus&mint=http://g/abfrage/&reload=true'));
  assert.deepEqual(p, { store: 'http://t/upd', target: 'http://g/', resource: 'http://g/q/1', json: 'http://v/json', provenance: 'http://v/aus', mint: 'http://g/abfrage/', reload: true });
});

test('mint defaults to {target}query/ and reload to false', () => {
  const p = store.readStoreParams(new URLSearchParams('store=http://t/upd&target=http://g/'));
  assert.equal(p.mint, 'http://g/query/');
  assert.equal(p.reload, false);
  assert.equal(p.resource, null);
});

test('invalid IRIs switch store mode off or drop the optional parameter', () => {
  assert.equal(store.readStoreParams(new URLSearchParams('store=javascript:alert(1)&target=http://g/')), null);
  assert.equal(store.readStoreParams(new URLSearchParams('store=http://t/upd&target=http://g/> }')), null);
  const p = store.readStoreParams(new URLSearchParams('store=http://t/upd&target=http://g/&resource=urn:x y&provenance=nope'));
  assert.equal(p.resource, null);
  assert.equal(p.provenance, null);
});

test('isIri accepts http(s) and urn IRIs without forbidden characters', () => {
  assert.ok(store.isIri('https://demo.eccenca.com/a/b#c'));
  assert.ok(store.isIri('urn:uuid:1234'));
  assert.ok(!store.isIri('http://a/b c'));
  assert.ok(!store.isIri('http://a/<b>'));
  assert.ok(!store.isIri('relative/path'));
  assert.ok(!store.isIri(''));
});

// ---- SELECT analysis ---------------------------------------------------------------------------

test('splitPrologue separates PREFIX/BASE lines from the query body', () => {
  const { prologue, body } = store.splitPrologue(SELECT);
  assert.equal(prologue.trim().split('\n').length, 2);
  assert.ok(body.startsWith('SELECT DISTINCT'));
});

test('projectedVariables reads plain and aliased variables', () => {
  assert.deepEqual(store.projectedVariables(SELECT), ['Person_1', 'Fall_2', 'Person_1_label']);
  assert.deepEqual(store.projectedVariables('SELECT ?a (COUNT(?b) AS ?n) WHERE { ?a ?p ?b } GROUP BY ?a'), ['a', 'n']);
});

test('projectedVariables of SELECT * are all variables of the WHERE clause', () => {
  assert.deepEqual(store.projectedVariables('SELECT * WHERE { ?x <http://p> ?y . ?y a ?t }'), ['x', 'y', 't']);
});

test('projectedVariables rejects what is not a SELECT', () => {
  assert.throws(() => store.projectedVariables('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'), /SELECT/);
});

test('stripSolutionLimit removes a trailing LIMIT and OFFSET', () => {
  assert.ok(!/LIMIT/.test(store.stripSolutionLimit(SELECT)));
  assert.equal(store.stripSolutionLimit('SELECT ?a WHERE { ?a ?b ?c }\nORDER BY ?a\nLIMIT 10 OFFSET 5'), 'SELECT ?a WHERE { ?a ?b ?c }\nORDER BY ?a');
  assert.equal(store.stripSolutionLimit('SELECT ?a WHERE { ?a ?b ?c }'), 'SELECT ?a WHERE { ?a ?b ?c }');
});

// ---- CONSTRUCT ---------------------------------------------------------------------------------

test('buildConstruct keeps the prologue and runs the SELECT, without its limit, as a subquery', () => {
  const c = store.buildConstruct(SELECT, {});
  assert.ok(c.startsWith('PREFIX rdf:'));
  assert.match(c, /CONSTRUCT \{/);
  assert.match(c, /\{\s*SELECT DISTINCT \?Person_1 \?Fall_2 \?Person_1_label WHERE/);
  assert.ok(!/LIMIT/.test(c));
});

test('buildConstruct replaces unbound values, so an empty OPTIONAL exports nothing', () => {
  const c = store.buildConstruct(SELECT, {});
  assert.match(c, /\(COALESCE\(\?Person_1_label, <urn:x-cmem-sparnatural:unbound>\) AS \?b_Person_1_label\)/);
  // every branch is bound through the subquery variable, none stands alone
  assert.ok(!/\{\s*\}\s*UNION/.test(c));
});

test('buildConstruct exports types, literal properties and links between the selected resources', () => {
  const c = store.buildConstruct(SELECT, {});
  assert.match(c, /\?b_Person_1 a \?type_Person_1 \./);
  assert.match(c, /\?b_Person_1 \?lit_p_Person_1 \?lit_o_Person_1 \./);
  assert.match(c, /FILTER\(isLiteral\(\?lit_o_Person_1\)\)/);
  assert.match(c, /\?b_Person_1 \?link_Person_1_Fall_2 \?b_Fall_2 \./);
  assert.match(c, /\?b_Fall_2 \?link_Fall_2_Person_1 \?b_Person_1 \./);
  assert.match(c, /\}\s*UNION \{/);
});

test('buildConstruct adds provenance to every typed resource when provenance and resource are given', () => {
  const c = store.buildConstruct(SELECT, { provenance: 'http://v/ausAbfrage', resource: 'http://g/abfrage/1' });
  assert.match(c, /\?prov_Person_1 <http:\/\/v\/ausAbfrage> <http:\/\/g\/abfrage\/1> \./);
  assert.match(c, /\{ \?b_Fall_2 a \?type_Fall_2 \. BIND\(\?b_Fall_2 AS \?prov_Fall_2\) \}/);
  assert.ok(!/ausAbfrage/.test(store.buildConstruct(SELECT, { provenance: 'http://v/ausAbfrage' })));
});

test('buildConstruct needs at least one projected variable', () => {
  assert.throws(() => store.buildConstruct('SELECT WHERE { }', {}), /variable/);
});

// ---- template ----------------------------------------------------------------------------------

test('fillTemplate inserts IRIs as <...> and values as escaped literals', () => {
  const out = store.fillTemplate('INSERT DATA { GRAPH {{target}} { {{resource}} <http://l> {{label}}@de ; <http://s> {{select}} } }', {
    target: 'http://g/', resource: 'http://g/q/1', label: 'Say "hi"\nnow', select: 'SELECT ?a WHERE { ?a ?b """x""" }',
  });
  assert.equal(out, 'INSERT DATA { GRAPH <http://g/> { <http://g/q/1> <http://l> "Say \\"hi\\"\\nnow"@de ; <http://s> "SELECT ?a WHERE { ?a ?b \\"\\"\\"x\\"\\"\\" }" } }');
});

test('fillTemplate rejects a placeholder it has no value for', () => {
  assert.throws(() => store.fillTemplate('INSERT DATA { {{target}} <http://p> {{unknown}} }', { target: 'http://g/' }), /unknown/);
});

test('fillTemplate rejects an IRI value that is not an IRI', () => {
  assert.throws(() => store.fillTemplate('{{target}}', { target: 'http://g/> } ; DROP ALL ; #' }), /IRI/);
});

test('templateQuery only accepts update templates from shape catalogs', () => {
  const q = store.templateQuery('http://t/upd');
  assert.match(q, /GRAPH \?catalog/);
  assert.match(q, /\?catalog a <https:\/\/vocab\.eccenca\.com\/shui\/ShapeCatalog>/);
  assert.match(q, /<http:\/\/t\/upd> a <https:\/\/vocab\.eccenca\.com\/shui\/SparqlUpdate> ;\s*<https:\/\/vocab\.eccenca\.com\/shui\/queryText> \?text/);
});

test('firstValue reads one binding or null', () => {
  assert.equal(store.firstValue({ results: { bindings: [{ text: { type: 'literal', value: 'X' } }] } }, 'text'), 'X');
  assert.equal(store.firstValue({ results: { bindings: [] } }, 'text'), null);
});

test('savedQuery reads the stored JSON and label of the resource in the target graph', () => {
  const q = store.savedQuery({ target: 'http://g/', resource: 'http://g/q/1', json: 'http://v/json' });
  assert.match(q, /GRAPH <http:\/\/g\/> \{/);
  assert.match(q, /OPTIONAL \{ <http:\/\/g\/q\/1> <http:\/\/v\/json> \?json \. \}/);
  assert.match(q, /OPTIONAL \{ <http:\/\/g\/q\/1> <http:\/\/www\.w3\.org\/2000\/01\/rdf-schema#label> \?label \. \}/);
  assert.equal(store.savedQuery({ target: 'http://g/', resource: 'http://g/q/1', json: null }).includes('?json .'), false);
});

test('mintResource appends a uuid to the prefix', () => {
  assert.equal(store.mintResource('http://g/abfrage/', '0a1b'), 'http://g/abfrage/0a1b');
});
