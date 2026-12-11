'use strict';
// Per-graph profiling of an import closure. A small in-memory quad store answers the profile queries by their
// "# sparnatural:<kind> <iri>…" header, so the joined per-graph profile can be compared with a brute-force profile
// of the merged closure (the semantics of default-graph-uri).
const test = require('node:test');
const assert = require('node:assert/strict');
const profile = require('../lib/profile.js');
const stats = require('../lib/stats.js');
const { RDFS_LABEL, XSD_STRING, V, G, QUADS, iris, fakeStore, bruteForceFacts, factsOf, sorted, ALL_GRAPHS, CLOSURE } = require('./quadstore.js');

test('importClosure: breadth first over owl:imports, cycles cut, only readable graphs', async () => {
  const { exec } = fakeStore(QUADS);
  assert.deepEqual(await profile.importClosure(exec, G('main'), new Set(ALL_GRAPHS)), CLOSURE);
  assert.deepEqual(await profile.importClosure(exec, G('data'), new Set(ALL_GRAPHS)), [G('data'), G('catalog'), G('main'), G('links'), G('vocab')]);
  const readable = new Set(ALL_GRAPHS.filter((g) => g !== G('data')));
  const restricted = fakeStore(QUADS, { readable });
  // data is not readable: it is left out and its imports are not followed (catalog is reachable only through it)
  assert.deepEqual(await profile.importClosure(restricted.exec, G('main'), readable), [G('main'), G('links'), G('vocab')]);
  assert.deepEqual(await profile.importClosure(restricted.exec, G('data'), readable), []);
});

test('profileProperties: the joined per-graph profile has exactly the facts of the merged closure', async () => {
  const { exec } = fakeStore(QUADS);
  const graphs = await profile.describeGraphs(exec, CLOSURE);
  const known = new Set(graphs.flatMap((g) => g.types.map((t) => t.c)).filter((c) => !stats.isNoise(c)));
  const bindings = await profile.profileProperties(exec, graphs, { classes: known });
  const props = stats.parseProperties({ results: { bindings } });
  assert.deepEqual(sorted(factsOf(props)), sorted(bruteForceFacts(QUADS, CLOSURE)));
  // the cross-graph facts are there: catalogue range, link subject, both elsewhere, literal in another graph
  const facts = factsOf(props);
  for (const f of [`${V}Crime ${V}kind ${V}Concept`, `${V}Person ${V}sameAs ${V}Crime`, `${V}Person ${V}owns ${V}Weapon`,
    `${V}Person ${V}nick ${XSD_STRING}`, `${V}Weapon ${V}serial ${XSD_STRING}`, `${V}Person ${V}category ${V}Concept`]) {
    assert.ok(facts.has(f), f);
  }
  for (const f of facts) assert.doesNotMatch(f, /secret|ally|Secret/);
});

test('profileProperties: restricted reader gets the facts of the readable closure only, no query on other graphs', async () => {
  const readable = new Set(ALL_GRAPHS.filter((g) => g !== G('catalog')));
  const store = fakeStore(QUADS, { readable });
  const closure = await profile.importClosure(store.exec, G('main'), readable);
  const graphs = await profile.describeGraphs(store.exec, closure);
  const known = new Set(graphs.flatMap((g) => g.types.map((t) => t.c)).filter((c) => !stats.isNoise(c)));
  const props = stats.parseProperties({ results: { bindings: await profile.profileProperties(store.exec, graphs, { classes: known }) } });
  assert.deepEqual(sorted(factsOf(props)), sorted(bruteForceFacts(QUADS, store.datasetOf(G('main')))));
});

test('profileProperties: only the given classes, still exact for them', async () => {
  const { exec, queries } = fakeStore(QUADS);
  const graphs = await profile.describeGraphs(exec, CLOSURE);
  queries.length = 0;
  const classes = new Set([V + 'Person']);
  const props = stats.parseProperties({ results: { bindings: await profile.profileProperties(exec, graphs, { classes }) } });
  assert.deepEqual(sorted(factsOf(props)), sorted(bruteForceFacts(QUADS, CLOSURE, { classes })));
  const local = queries.filter((q) => /^# sparnatural:(rel|lit) /m.test(q));
  assert.ok(local.length > 0);
  for (const q of local) assert.match(q, new RegExp(`^# sparnatural:(rel|lit) <[^>]+> <${V}Person>`, 'm'));
});

test('profileProperties: subject joins start from the smaller side', async () => {
  const { exec, queries } = fakeStore(QUADS);
  const graphs = await profile.describeGraphs(exec, CLOSURE);
  const known = new Set([V + 'Crime', V + 'Person', V + 'Weapon', V + 'Concept']);
  // links is small (3 triples) against data's 7 typed resources: the links triples drive (subquery first)
  await profile.profileProperties(exec, graphs, { classes: known });
  const subj = (a, g) => queries.find((q) => q.startsWith(`# sparnatural:subj <${a}> <${g}>`));
  assert.match(subj(G('data'), G('links')), /\{ SELECT \?s \?p \?oc \?dt \(COUNT\(\*\) AS \?k\)/);
  // data (23 triples) against catalog's 3 typed resources: the catalog types drive (plain join)
  assert.doesNotMatch(subj(G('catalog'), G('data')), /\{ SELECT/);
});

test('profileProperties: graphs without known classes are never the subject side of a join, at most 4 queries at a time', async () => {
  const store = fakeStore(QUADS);
  const graphs = await profile.describeGraphs(store.exec, CLOSURE);
  let running = 0;
  let peak = 0;
  const seen = [];
  const exec = async (q, o) => {
    seen.push(q);
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    return store.exec(q, o);
  };
  await profile.profileProperties(exec, graphs, { classes: new Set([V + 'Crime', V + 'Person', V + 'Weapon', V + 'Concept']) });
  assert.ok(peak > 1 && peak <= 4, 'peak ' + peak);
  // vocab only has noise classes: its subjects never get a domain, so it is never the typed subject side
  for (const q of seen) {
    const m = q.match(/^# sparnatural:(\w+)(.*)$/m);
    if (!m) continue;
    const [kind, args] = [m[1], iris(m[2])];
    if (kind === 'obj' || kind === 'rel' || kind === 'lit') assert.notEqual(args[0], G('vocab'), q);
    if (kind === 'subj' || kind === 'subjobj') assert.notEqual(args[0], G('vocab'), q);
  }
});

test('graph queries name their graph with GRAPH <g>, never FROM (FROM <g> pulls in the imports of g)', () => {
  const qs = [profile.typesQuery(G('a')), profile.sizeQuery(G('a')), ...profile.propertiesQueries(V + 'C', { graph: G('a') }),
    profile.objectQuery(G('a'), G('b')), profile.subjectQuery(G('a'), G('b'), true), profile.subjectQuery(G('a'), G('b'), false),
    profile.subjectObjectQuery(G('a'), G('b'), G('c'), true), profile.subjectObjectQuery(G('a'), G('b'), G('c'), false), profile.importsQuery([G('a')])];
  for (const q of qs) {
    assert.doesNotMatch(q, /\bFROM\b/);
    assert.match(q, /^# sparnatural:\w+/);
  }
});

test('collectStats: with the readable graphs, the import closure is profiled per graph, same facts as the merged closure', async () => {
  const store = fakeStore(QUADS);
  const s = await stats.collectStats(store.exec, G('main'), 'en', null, { listGraphs: async () => ALL_GRAPHS });
  assert.deepEqual(sorted(factsOf(s.properties)), sorted(bruteForceFacts(QUADS, CLOSURE)));
  assert.ok(store.queries.some((q) => /^# sparnatural:subjobj/m.test(q)));
  // instance counts stay exact (one dataset query): the weapon typed in two graphs counts once
  assert.equal(s.classes.find((c) => c.iri === V + 'Weapon').count, 1);
});

test('collectStats: the focus callback gets the classes; without a focus (statistics mode) the per-graph profile runs', async () => {
  const store = fakeStore(QUADS);
  let got;
  const s = await stats.collectStats(store.exec, G('main'), 'en', null, {
    listGraphs: async () => ALL_GRAPHS,
    focus: async (classIris) => { got = classIris; return null; },
  });
  assert.deepEqual(new Set(got), new Set([V + 'Crime', V + 'Person', V + 'Weapon', V + 'Concept']));
  assert.deepEqual(sorted(factsOf(s.properties)), sorted(bruteForceFacts(QUADS, CLOSURE)));
  assert.ok(store.queries.some((q) => /^# sparnatural:obj/m.test(q)));
});

test('collectStats: without the readable graphs (list failed), the dataset queries run as before', async () => {
  const store = fakeStore(QUADS);
  const s = await stats.collectStats(store.exec, G('main'), 'en', null, { listGraphs: async () => { throw new Error('HTTP 500'); } });
  assert.equal(store.queries.filter((q) => /^# sparnatural:/m.test(q)).length, 0);
  assert.deepEqual(sorted(factsOf(s.properties)), sorted(bruteForceFacts(QUADS, CLOSURE))); // the dataset is the closure
  assert.ok(store.queries.some((q) => /BIND\(<http:\/\/v\/Crime> AS \?c\)/.test(q))); // per-class queries on the dataset
});

test('describeGraphs: a closure of one graph needs no size (no joins), several do', async () => {
  const store = fakeStore(QUADS);
  const [one] = await profile.describeGraphs(store.exec, [G('data')]);
  assert.equal(store.queries.filter((q) => /^# sparnatural:size/m.test(q)).length, 0);
  assert.ok(one.types.length > 0);
  await profile.describeGraphs(store.exec, CLOSURE);
  assert.equal(store.queries.filter((q) => /^# sparnatural:size/m.test(q)).length, CLOSURE.length);
});
