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
  assert.deepEqual(p, { store: 'http://t/upd', target: 'http://g/', resource: 'http://g/q/1', json: 'http://v/json', provenance: 'http://v/aus', reference: [], mint: 'http://g/abfrage/', reload: true });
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

test('reference is a whitespace-separated list of class IRIs, invalid ones dropped', () => {
  const p = store.readStoreParams(new URLSearchParams({ store: 'http://t/upd', target: 'http://g/', reference: 'http://ex/Gemeinde  nope http://ex/Kreis' }));
  assert.deepEqual(p.reference, ['http://ex/Gemeinde', 'http://ex/Kreis']);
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

// as the query builder writes it: the linked case is hidden in the results (not projected)
const HIDDEN = `PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX ex: <http://ex/>
SELECT DISTINCT ?Waffe ?Waffe_label WHERE {
  ?Waffe rdf:type <http://ex/Waffe>;
    rdfs:label ?Waffe_label;
    ^<http://ex/bezugswaffe> ?Waffenbezug.
  ?Waffenbezug rdf:type ex:Waffenbezug.
}
LIMIT 1000`;

test('whereVariables lists every variable of the WHERE clause, hidden ones included', () => {
  assert.deepEqual(store.whereVariables(HIDDEN), ['Waffe', 'Waffe_label', 'Waffenbezug']);
});

test('classesByVariable reads full and prefixed class IRIs of the type patterns', () => {
  assert.deepEqual(store.classesByVariable(HIDDEN), { Waffe: ['http://ex/Waffe'], Waffenbezug: ['http://ex/Waffenbezug'] });
  assert.deepEqual(store.classesByVariable(SELECT), { Person_1: ['http://ex/Person'], Fall_2: ['http://ex/Fall'] });
});

test('buildConstruct keeps the prologue and runs the query, without its limit, as a subquery over all its variables', () => {
  const c = store.buildConstruct(HIDDEN, {});
  assert.ok(c.startsWith('PREFIX rdf:'));
  assert.match(c, /CONSTRUCT \{/);
  assert.match(c, /SELECT DISTINCT \?Waffe \?Waffe_label \?Waffenbezug WHERE \{/);
  assert.ok(!/LIMIT/.test(c));
});

test('buildConstruct writes every resource with the class the query selected it by, hidden ones too', () => {
  const c = store.buildConstruct(HIDDEN, {});
  assert.match(c, /\?r_Waffe a <http:\/\/ex\/Waffe> \./);
  assert.match(c, /\?r_Waffenbezug a <http:\/\/ex\/Waffenbezug> \./);
  assert.match(c, /\(IF\(isIRI\(\?Waffenbezug\), \?Waffenbezug, \?unbound_\) AS \?r_Waffenbezug\)/);
  // the empty branch makes every row count, so the fixed triples do not depend on any other branch matching
  assert.match(c, /\{ \}\s*UNION/);
  // no data-dependent type export where the class is known
  assert.ok(!/\?type_Waffe /.test(c));
});

test('buildConstruct takes the types from the data where the query names no class', () => {
  const c = store.buildConstruct('SELECT ?x ?y WHERE { ?x <http://p> ?y }', {});
  assert.ok(!/\?r_x a </.test(c));
  assert.match(c, /\{ \?b_x \?out_p_x \?out_o_x \./);
});

test('buildConstruct replaces unbound values, so an empty OPTIONAL exports nothing', () => {
  const c = store.buildConstruct(SELECT, {});
  assert.match(c, /\(COALESCE\(\?Person_1_label, <urn:x-cmem-sparnatural:unbound>\) AS \?b_Person_1_label\)/);
});

test('buildConstruct exports every statement about and pointing at each resource (symmetric CBD)', () => {
  const c = store.buildConstruct(HIDDEN, {});
  for (const v of ['Waffe', 'Waffenbezug']) {
    assert.ok(c.includes(`?b_${v} ?out_p_${v} ?out_o_${v} .`), v);
    assert.ok(c.includes(`?in_s_${v} ?in_p_${v} ?b_${v} .`), v);
  }
  assert.ok(!/isLiteral/.test(c));
});

test('buildConstruct gives the resources at the other end of a statement their types, not the classes', () => {
  const c = store.buildConstruct(HIDDEN, {});
  assert.match(c, /\?out_o_Waffe a \?out_t_Waffe \./);
  assert.match(c, /\?in_s_Waffe a \?in_t_Waffe \./);
  assert.match(c, /OPTIONAL \{ \?out_o_Waffe a \?out_t_Waffe \. FILTER\(\?out_p_Waffe != <http:\/\/www\.w3\.org\/1999\/02\/22-rdf-syntax-ns#type>\) \}/);
});

test('buildConstruct adds provenance to every resource when provenance and resource are given', () => {
  const c = store.buildConstruct(HIDDEN, { provenance: 'http://v/ausAbfrage', resource: 'http://g/abfrage/1' });
  assert.match(c, /\?r_Waffe <http:\/\/v\/ausAbfrage> <http:\/\/g\/abfrage\/1> \./);
  assert.match(c, /\?r_Waffenbezug <http:\/\/v\/ausAbfrage> <http:\/\/g\/abfrage\/1> \./);
  assert.ok(!/ausAbfrage/.test(store.buildConstruct(HIDDEN, { provenance: 'http://v/ausAbfrage' })));
});

test('buildConstruct exports no statements pointing at a resource of a reference class', () => {
  const c = store.buildConstruct(HIDDEN, { reference: ['http://ex/Waffenbezug'], provenance: 'http://v/ausAbfrage', resource: 'http://g/abfrage/1' });
  assert.ok(!/in_[spt]_Waffenbezug/.test(c));
  // everything else stays: the statements about it, its class and provenance, and the other resources
  assert.ok(c.includes('UNION { ?b_Waffenbezug ?out_p_Waffenbezug ?out_o_Waffenbezug .'));
  assert.match(c, /\?r_Waffenbezug a <http:\/\/ex\/Waffenbezug> \./);
  assert.match(c, /\?r_Waffenbezug <http:\/\/v\/ausAbfrage> <http:\/\/g\/abfrage\/1> \./);
  assert.ok(c.includes('UNION { ?in_s_Waffe ?in_p_Waffe ?b_Waffe .'));
});

test('buildConstruct keeps the projection of an aggregating query', () => {
  const c = store.buildConstruct('SELECT ?a (COUNT(?b) AS ?n) WHERE { ?a a <http://ex/A> ; <http://p> ?b } GROUP BY ?a', {});
  assert.match(c, /SELECT \?a \(COUNT\(\?b\) AS \?n\) WHERE/);
  assert.ok(!/\?b_b\b/.test(c));
});

test('buildConstruct needs at least one variable', () => {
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
