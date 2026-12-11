'use strict';
// Test helper: a tiny quad store that answers the queries of profile.js, probe.js and stats.js by their
// "# sparnatural:<kind> <iri>…" header (dataset queries without header: classes, labels, depictions), optionally
// with a read restriction like DataPlatform's; plus a brute-force profile of the merged closure to compare with.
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

/** Test data: main imports data, links and vocab; data imports catalog; catalog imports main (cycle); outside is not imported. */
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
  [V + 'weapon1', V + 'sameAs', V + 'crime2', G('links')], // a second domain of sameAs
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
      const perClass = query.match(/BIND\(<([^>]+)> AS \?c\)/);
      if (perClass) {
        // stats.propertiesQueries on the dataset: relations (with ?oc) or literals of one class, merged graphs
        const c = perClass[1];
        const merged = quads.filter((q) => graphs.includes(q[3]));
        const typesOf = (x) => [...new Set(merged.filter((q) => q[0] === x && q[1] === RDF_TYPE && !isLit(q[2])).map((q) => q[2]))];
        const rows = [];
        for (const [s, p, o] of merged) {
          if (p === RDF_TYPE || !typesOf(s).includes(c)) continue;
          if (/\?oc/.test(query) && !isLit(o)) {
            const ocs = typesOf(o);
            if (ocs.length) for (const oc of ocs) rows.push({ c, p, oc });
            else rows.push({ c, p });
          }
          if (!/\?oc/.test(query) && isLit(o)) rows.push({ c, p, dt: dtOf(o) });
        }
        return res(group(rows));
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
      // probes (probe.js): on the dataset of default-graph-uri, i.e. the merged readable closure
      case 'has': case 'range': case 'domains': case 'labeltype': {
        const graphs = opts.graph ? datasetOf(opts.graph) : [...new Set(quads.map((q) => q[3]))].filter(canRead);
        const merged = quads.filter((q) => graphs.includes(q[3]));
        const typesOf = (x) => [...new Set(merged.filter((q) => q[0] === x && q[1] === RDF_TYPE && !isLit(q[2])).map((q) => q[2]))];
        const [e, p] = rest;
        const limit1 = /\bLIMIT 1\s*$/.test(query);
        if (kind === 'domains') {
          const allowed = valuesOf(query, 'd');
          const ds = [];
          for (const [x, pp, o] of merged) {
            if (pp !== p || isLit(o) || !typesOf(o).includes(e)) continue;
            for (const d of typesOf(x)) if (allowed.has(d) && !ds.includes(d)) ds.push(d);
          }
          return res((limit1 ? ds.slice(0, 1) : ds).map((d) => ({ d })));
        }
        const triples = merged.filter((q) => q[1] === p && typesOf(q[0]).includes(e));
        if (kind === 'has') return { boolean: triples.length > 0 };
        if (kind === 'labeltype') {
          const l = triples.find((q) => isLit(q[2]));
          return res(l ? [{ dt: dtOf(l[2]) }] : []);
        }
        const rows = [];
        for (const [, , o] of triples) {
          if (isLit(o)) rows.push({ dt: dtOf(o) });
          else if (typesOf(o).length) for (const oc of typesOf(o)) rows.push({ oc });
          else rows.push({});
        }
        return res(group(rows));
      }
      default: throw new Error('unknown query kind ' + kind);
    }
  };
  return { exec, queries, datasetOf, readable };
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

module.exports = {
  RDF_TYPE, IMPORTS, XSD_STRING, LANGSTRING, OWL_CLASS, RDFS_LABEL, V, G, lit, isLit, QUADS, iris, valuesOf,
  fakeStore, bruteForceFacts, factsOf, sorted, ALL_GRAPHS, CLOSURE,
};
