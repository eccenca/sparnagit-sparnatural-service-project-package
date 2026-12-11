'use strict';
// Shapes mode from probes: the model built from the probes equals the model built from the full statistics, on the
// quad store of quadstore.js (cross-graph types, a link graph, a cycle, a graph outside the closure).
const test = require('node:test');
const assert = require('node:assert/strict');
const probe = require('../lib/probe.js');
const stats = require('../lib/stats.js');
const config = require('../lib/config.js');
const { RDF_TYPE, RDFS_LABEL, XSD_STRING, LANGSTRING, V, G, QUADS, iris, fakeStore, ALL_GRAPHS } = require('./quadstore.js');

const prop = (path, more = {}) => ({ path, inverse: false, name: null, order: null, class: null, datatype: null, ...more });
const shape = (cls, properties, order) => ({ id: 'http://s/' + cls, targetClass: V + cls, name: cls, icon: null, order, properties });
const SHAPES = [
  shape('Crime', [
    prop(V + 'kind', { class: V + 'Concept', order: 1 }), // object typed in the catalog graph
    prop(V + 'suspect', { class: V + 'Person', order: 2 }),
    prop(V + 'note', { datatype: LANGSTRING, order: 3 }),
    prop(V + 'absent', { class: V + 'Person', order: 4 }), // not in the data: dropped
    prop(V + 'sameAs', { inverse: true, order: 5 }), // domains from the data (Person, in the link graph)
  ], 1), // no label path listed: the hidden label property comes from the data
  shape('Person', [
    prop(V + 'name', { order: 1 }), // neither class nor datatype: range from the data
    prop(V + 'owns', { class: V + 'Gun', order: 2 }), // class not offered: range from the data (Weapon)
    prop(V + 'sameAs', { order: 3 }),
    prop(V + 'suspect', { inverse: true, class: V + 'Crime', order: 4 }),
    prop(V + 'nick', { datatype: XSD_STRING, order: 5 }), // subject typed in data, triple in links
    prop(RDF_TYPE, { order: 6 }), // never a property in the statistics
    prop(V + 'category', { order: 7 }), // subject in data, triple and object type in catalog
  ], 2),
  shape('Weapon', [prop(V + 'serial', { datatype: XSD_STRING, order: 1 })], 3),
  shape('Concept', [prop(RDFS_LABEL, { datatype: XSD_STRING, order: 1 })], 4),
  shape('Unused', [prop(V + 'x')], 5), // no instances: not applicable
];
const focusOf = (list) => async (classIris) => config.shapesFocus(list, classIris);
const models = async (store, graph, shapeList = SHAPES) => {
  const listGraphs = async () => ALL_GRAPHS.filter((g) => !store.readable || store.readable.has(g));
  const full = await stats.collectStats(store.exec, graph, 'en', null, { listGraphs });
  store.queries.length = 0;
  const probed = await stats.collectStats(store.exec, graph, 'en', null, { listGraphs, focus: focusOf(shapeList) });
  return { full: config.buildModel(full, shapeList, { shapes: 'auto' }), probed: config.buildModel(probed, shapeList, { shapes: 'auto' }) };
};

test('shapes mode: the model from probes equals the model from the full statistics', async () => {
  const store = fakeStore(QUADS);
  const { full, probed } = await models(store, G('main'));
  assert.equal(probed.mode, 'shapes');
  assert.deepEqual(probed, full);
  // the cases are really there
  const props = (cls) => probed.entities.find((e) => e.class === V + cls).properties;
  assert.deepEqual(props('Crime').find((p) => p.path === V + 'kind').range, { kind: 'entity', classes: [V + 'Concept'] });
  assert.ok(!props('Crime').some((p) => p.path === V + 'absent'));
  // two observed domains (Person in links, Weapon in links): all of them, not just one
  assert.deepEqual(new Set(props('Crime').find((p) => p.path === V + 'sameAs' && p.inverse).range.classes), new Set([V + 'Person', V + 'Weapon']));
  assert.ok(props('Crime').some((p) => p.path === RDFS_LABEL && p.labelRole && p.widget === null));
  assert.deepEqual(props('Person').find((p) => p.path === V + 'owns').range, { kind: 'entity', classes: [V + 'Weapon'] });
  assert.deepEqual(props('Person').find((p) => p.path === V + 'name').range, { kind: 'literal', datatype: XSD_STRING });
  assert.ok(props('Person').some((p) => p.path === V + 'nick'));
  assert.ok(!props('Person').some((p) => p.path === RDF_TYPE));
});

test('shapes mode: only probes run (no per-graph profile), each names its class and path', async () => {
  const store = fakeStore(QUADS);
  await models(store, G('main'));
  const kinds = store.queries.map((q) => (q.match(/^# sparnatural:(\w+)/m) || [])[1]).filter(Boolean);
  assert.ok(kinds.length > 0);
  assert.deepEqual([...new Set(kinds)].sort(), ['domains', 'has', 'labeltype', 'range']);
  for (const q of store.queries.filter((x) => /^# sparnatural:/m.test(x))) {
    assert.doesNotMatch(q, /\bFROM\b|GRAPH/); // the closure is the dataset (default-graph-uri)
    assert.ok(!iris(q.split('\n')[0]).includes(RDF_TYPE), 'rdf:type is never probed');
  }
});

test('shapes mode: restricted reader, same model from probes as from the full statistics', async () => {
  const store = fakeStore(QUADS, { readable: new Set(ALL_GRAPHS.filter((g) => g !== G('catalog'))) });
  const { full, probed } = await models(store, G('main'));
  assert.deepEqual(probed, full);
  // the catalog is not readable: no Concept instances, so the kind relation has no offered range left
  assert.ok(!probed.entities.some((e) => e.class === V + 'Concept'));
});

test('shapes mode: whole store (no graph) and a single graph work the same way', async () => {
  for (const graph of [null, G('data')]) {
    const store = fakeStore(QUADS);
    const { full, probed } = await models(store, graph);
    assert.deepEqual(probed, full, String(graph));
  }
});

test('probe queries: ASK for existence, exact ranges with counts (datatypes by frequency), LIMIT 1 where one answer is enough', () => {
  const has = probe.hasQuery(V + 'A', V + 'p');
  assert.match(has, /^# sparnatural:has <http:\/\/v\/A> <http:\/\/v\/p>\nASK \{ \?s a <http:\/\/v\/A> ; <http:\/\/v\/p> \?o \}$/);
  assert.match(probe.rangeQuery(V + 'A', V + 'p'), /SELECT \?oc \?dt \(COUNT\(\*\) AS \?n\)[\s\S]*GROUP BY \?oc \?dt/);
  assert.doesNotMatch(probe.rangeQuery(V + 'A', V + 'p'), /LIMIT/);
  assert.match(probe.domainsQuery(V + 'A', V + 'p', [V + 'B'], true), /VALUES \?d \{ <http:\/\/v\/B> \}[\s\S]*LIMIT 1$/);
  assert.doesNotMatch(probe.domainsQuery(V + 'A', V + 'p', [V + 'B'], false), /LIMIT/);
  assert.match(probe.labelTypeQuery(V + 'A', RDFS_LABEL), /FILTER\(isLiteral\(\?o\)\)[\s\S]*LIMIT 1$/);
});

test('probeShapes: at most 4 probes at a time', async () => {
  const store = fakeStore(QUADS);
  let running = 0;
  let peak = 0;
  const exec = async (q, o) => {
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    return store.exec(q, o);
  };
  const focus = config.shapesFocus(SHAPES, [V + 'Crime', V + 'Person', V + 'Weapon', V + 'Concept']);
  const props = await probe.probeShapes(exec, G('main'), focus);
  assert.ok(props.length > 0);
  assert.ok(peak > 1 && peak <= 4, 'peak ' + peak);
});
