'use strict';
// Per-graph profiling of an import closure. A small in-memory quad store answers the profile queries by their
// "# sparnatural:<kind> <iri>…" header, so the joined per-graph profile can be compared with a brute-force profile
// of the merged closure (the semantics of default-graph-uri).
const test = require('node:test');
const assert = require('node:assert/strict');
const profile = require('../lib/profile.js');
const stats = require('../lib/stats.js');

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const IMPORTS = 'http://www.w3.org/2002/07/owl#imports';
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const LANGSTRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
const OWL_CLASS = 'http://www.w3.org/2002/07/owl#Class';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const V = 'http://v/';
const G = (n) => `http://g/${n}/`;
const lit = (value, dt = XSD_STRING, lang) => ({ value, dt, lang });
const isLit = (o) => typeof o === 'object';

// main imports data, links and vocab; data imports catalog; catalog imports main (cycle); outside is not imported
const QUADS = [
  [G('main'), IMPORTS, G('data'), G('main')],
  [G('main'), IMPORTS, G('links'), G('main')],
  [G('main'), IMPORTS, G('vocab'), G('main')],
  [G('data'), IMPORTS, G('catalog'), G('data')],
  [G('catalog'), IMPORTS, G('main'), G('catalog')],
  // data: crimes with local and catalogue relations, persons
  ...[1, 2, 3].flatMap((i) => [
    [V + 'crime' + i, RDF_TYPE, V + 'Crime', G('data')],
    [V + 'crime' + i, RDFS_LABEL, lit('Crime ' + i), G('data')],
    [V + 'crime' + i, V + 'kind', V + 'kind' + (i % 2), G('data')], // object typed in catalog only
    [V + 'crime' + i, V + 'suspect', V + 'person' + i, G('data')], // object typed in data
    [V + 'crime' + i, V + 'note', lit('n', undefined, 'de'), G('data')],
  ]),
  ...[1, 2, 3].flatMap((i) => [
    [V + 'person' + i, RDF_TYPE, V + 'Person', G('data')],
    [V + 'person' + i, V + 'name', lit('P' + i), G('data')],
  ]),
  [V + 'weapon1', RDF_TYPE, V + 'Weapon', G('data')],
  // catalog: concepts, a weapon typed here as well, and a triple about a data subject
  [V + 'kind0', RDF_TYPE, V + 'Concept', G('catalog')],
  [V + 'kind1', RDF_TYPE, V + 'Concept', G('catalog')],
  [V + 'kind0', RDFS_LABEL, lit('Kind 0'), G('catalog')],
  [V + 'weapon1', RDF_TYPE, V + 'Weapon', G('catalog')],
  [V + 'weapon1', V + 'serial', lit('S1'), G('catalog')],
  [V + 'person1', V + 'category', V + 'kind1', G('catalog')], // subject typed in data, object typed here
  // links: subjects and objects typed elsewhere
  [V + 'person2', V + 'sameAs', V + 'crime1', G('links')],
  [V + 'person3', V + 'owns', V + 'weapon1', G('links')],
  [V + 'person3', V + 'nick', lit('x'), G('links')],
  // vocab: noise classes only
  [V + 'Crime', RDF_TYPE, OWL_CLASS, G('vocab')],
  [V + 'Crime', RDFS_LABEL, lit('Crime'), G('vocab')],
  // outside the closure: must not show up
  [V + 'crime1', V + 'secret', lit('s'), G('outside')],
  [V + 'thing', RDF_TYPE, V + 'Secret', G('outside')],
  [V + 'person1', V + 'ally', V + 'thing', G('outside')],
];

function iris(text) { return [...text.matchAll(/<([^>]*)>/g)].map((m) => m[1]); }
function valuesOf(query, v) {
  const m = query.match(new RegExp(`VALUES \\?${v} \\{([^}]*)\\}`));
  return m ? new Set(iris(m[1])) : null;
}
const uri = (value) => ({ type: 'uri', value });
const bind = (row) => Object.fromEntries(Object.entries(row).filter(([, x]) => x != null)
  .map(([k, x]) => [k, k === 'n' ? { type: 'literal', value: String(x) } : uri(x)]));
const dtOf = (o) => (o.lang ? LANGSTRING : o.dt);

/** A quad store that answers exactly the queries of profile.js and stats.js, with optional read restriction. */
function fakeStore(quads, { readable = null } = {}) {
  const canRead = (g) => !readable || readable.has(g);
  const inG = (g) => quads.filter((q) => q[3] === g);
  const typesIn = (g, s) => inG(g).filter((q) => q[0] === s && q[1] === RDF_TYPE && !isLit(q[2])).map((q) => q[2]);
  const group = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = JSON.stringify([r.c, r.p, r.oc, r.dt, r.g, r.i]);
      m.set(k, { ...r, n: (m.get(k) ? m.get(k).n : 0) + (r.k || 1) });
    }
    return [...m.values()].map(({ k, ...r }) => r);
  };
  const datasetOf = (graph) => {
    const out = []; const todo = [graph];
    while (todo.length) {
      const g = todo.shift();
      if (out.includes(g) || !canRead(g)) continue;
      out.push(g);
      for (const q of inG(g)) if (q[0] === g && q[1] === IMPORTS) todo.push(q[2]);
    }
    return out;
  };
  const queries = [];
  const exec = async (query, opts = {}) => {
    queries.push(query);
    const head = query.match(/^# sparnatural:(\S+)(.*)$/m);
    const res = (rows) => ({ results: { bindings: rows.map(bind) } });
    if (!head) {
      // dataset queries of stats.js (classes, labels, depictions)
      const graphs = opts.graph ? datasetOf(opts.graph) : [...new Set(quads.map((q) => q[3]))].filter(canRead);
      if (/COUNT\(DISTINCT \?s\) AS \?n\) WHERE \{ \?s a \?c/.test(query)) {
        const m = new Map();
        for (const q of quads) if (graphs.includes(q[3]) && q[1] === RDF_TYPE && !isLit(q[2])) {
          if (!m.has(q[2])) m.set(q[2], new Set());
          m.get(q[2]).add(q[0]);
        }
        return res([...m].map(([c, s]) => ({ c, n: s.size })));
      }
      return res([]);
    }
    const [kind, rest] = [head[1], iris(head[2])];
    for (const g of rest.filter((x) => x.startsWith('http://g/'))) {
      if (!canRead(g)) throw new Error('HTTP 403: Illegal access to graphs: ' + g);
    }
    const paths = valuesOf(query, 'p');
    const okPath = (p) => p !== RDF_TYPE && (!paths || paths.has(p));
    switch (kind) {
      case 'imports': {
        const frontier = valuesOf(query, 'g');
        return res(quads.filter((q) => frontier.has(q[3]) && q[0] === q[3] && q[1] === IMPORTS && !isLit(q[2])).map((q) => ({ g: q[3], i: q[2] })));
      }
      case 'types': {
        const [g] = rest;
        const m = new Map();
        for (const q of inG(g)) if (q[1] === RDF_TYPE && !isLit(q[2])) { if (!m.has(q[2])) m.set(q[2], new Set()); m.get(q[2]).add(q[0]); }
        return res([...m].map(([c, s]) => ({ c, n: s.size })));
      }
      case 'size': return res([{ n: inG(rest[0]).length }]);
      case 'rel': case 'lit': {
        const [g, c] = rest;
        const rows = [];
        for (const [s, p, o] of inG(g)) {
          if (!okPath(p) || !typesIn(g, s).includes(c)) continue;
          if (kind === 'lit' && isLit(o)) rows.push({ c, p, dt: dtOf(o) });
          if (kind === 'rel' && !isLit(o)) {
            const ocs = typesIn(g, o);
            if (ocs.length) for (const oc of ocs) rows.push({ c, p, oc });
            else rows.push({ c, p });
          }
        }
        return res(group(rows));
      }
      case 'obj': {
        const [g, a] = rest;
        const rows = [];
        for (const [s, p, o] of inG(g)) {
          if (!okPath(p) || isLit(o)) continue;
          for (const c of typesIn(g, s)) for (const oc of typesIn(a, o)) rows.push({ c, p, oc });
        }
        return res(group(rows));
      }
      case 'subj': {
        const [a, g] = rest;
        const rows = [];
        for (const [s, p, o] of inG(g)) {
          if (!okPath(p)) continue;
          for (const c of typesIn(a, s)) {
            if (isLit(o)) rows.push({ c, p, dt: dtOf(o) });
            else {
              const ocs = typesIn(g, o);
              if (ocs.length) for (const oc of ocs) rows.push({ c, p, oc });
              else rows.push({ c, p });
            }
          }
        }
        return res(group(rows));
      }
      case 'subjobj': {
        const [a, g, a2] = rest;
        const rows = [];
        for (const [s, p, o] of inG(g)) {
          if (!okPath(p) || isLit(o)) continue;
          for (const c of typesIn(a, s)) for (const oc of typesIn(a2, o)) rows.push({ c, p, oc });
        }
        return res(group(rows));
      }
      default: throw new Error('unknown query kind ' + kind);
    }
  };
  return { exec, queries, datasetOf };
}

/** Facts (domain path range) of the merged closure: the semantics of a default-graph-uri dataset. */
function bruteForceFacts(quads, graphs, { classes = null, paths = null } = {}) {
  const merged = quads.filter((q) => graphs.includes(q[3]));
  const types = (x) => [...new Set(merged.filter((q) => q[0] === x && q[1] === RDF_TYPE && !isLit(q[2])).map((q) => q[2]))];
  const facts = new Set();
  for (const [s, p, o] of merged) {
    if (p === RDF_TYPE || (paths && !paths.has(p))) continue;
    for (const c of types(s)) {
      if (stats.isNoise(c) || (classes && !classes.has(c))) continue;
      if (isLit(o)) facts.add(`${c} ${p} ${dtOf(o)}`);
      else {
        const ocs = types(o);
        if (ocs.length) for (const oc of ocs) facts.add(`${c} ${p} ${oc}`);
        else facts.add(`${c} ${p} `);
      }
    }
  }
  return facts;
}
function factsOf(properties) {
  const facts = new Set();
  for (const p of properties) {
    if (!p.objectClasses.length && !p.datatypes.length) facts.add(`${p.domain} ${p.path} `);
    for (const oc of p.objectClasses) facts.add(`${p.domain} ${p.path} ${oc}`);
    for (const dt of p.datatypes) facts.add(`${p.domain} ${p.path} ${dt}`);
  }
  return facts;
}
const sorted = (set) => [...set].sort();
const ALL_GRAPHS = [...new Set(QUADS.map((q) => q[3]))];
const CLOSURE = [G('main'), G('data'), G('links'), G('vocab'), G('catalog')];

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

test('profileProperties: with a focus, only its classes and paths, still exact for them', async () => {
  const { exec, queries } = fakeStore(QUADS);
  const graphs = await profile.describeGraphs(exec, CLOSURE);
  const focus = { classes: new Set([V + 'Person']), paths: new Set([V + 'owns', V + 'sameAs', RDFS_LABEL, V + 'name']) };
  queries.length = 0;
  const props = stats.parseProperties({ results: { bindings: await profile.profileProperties(exec, graphs, focus) } });
  assert.deepEqual(sorted(factsOf(props)), sorted(bruteForceFacts(QUADS, CLOSURE, focus)));
  // per-class queries run for the focus classes only; paths are filtered afterwards (a path list in the query
  // makes GraphDB scan those predicates first, slower than the whole class)
  const local = queries.filter((q) => /^# sparnatural:(rel|lit) /m.test(q));
  assert.ok(local.length > 0);
  for (const q of local) {
    assert.match(q, new RegExp(`^# sparnatural:(rel|lit) <[^>]+> <${V}Person>`, 'm'));
    assert.doesNotMatch(q, /VALUES \?p|\?p IN/);
  }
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

test('collectStats: focus callback gets the classes, its focus restricts the properties', async () => {
  const store = fakeStore(QUADS);
  let got;
  const focus = { classes: [V + 'Crime'], paths: [V + 'kind', RDFS_LABEL] };
  const s = await stats.collectStats(store.exec, G('main'), 'en', null, {
    listGraphs: async () => ALL_GRAPHS,
    focus: async (classIris) => { got = classIris; return focus; },
  });
  assert.deepEqual(new Set(got), new Set([V + 'Crime', V + 'Person', V + 'Weapon', V + 'Concept']));
  assert.deepEqual(sorted(factsOf(s.properties)),
    sorted(bruteForceFacts(QUADS, CLOSURE, { classes: new Set(focus.classes), paths: new Set(focus.paths) })));
  assert.equal(s.classes.length, 4); // all classes stay (counts, ranges)
});

test('collectStats: without the readable graphs (list failed), the dataset queries run as before', async () => {
  const store = fakeStore(QUADS);
  await stats.collectStats(store.exec, G('main'), 'en', null, { listGraphs: async () => { throw new Error('HTTP 500'); } });
  assert.equal(store.queries.filter((q) => /^# sparnatural:/m.test(q)).length, 0);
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
