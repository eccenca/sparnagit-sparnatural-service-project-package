/*
 * Property profile of a graph's owl:imports closure, one graph at a time.
 *
 * GraphDB looks every pattern up once per graph of a multi-graph dataset, so a query over the closure (what
 * default-graph-uri gives) costs about as many times a single-graph query as the closure has graphs, whatever their
 * size (11 graphs: 43 s instead of 4.8 s for the same count). Here every query names its graphs as constants,
 * GRAPH <g> { … }, and the cross-graph parts are joined pairwise:
 *
 *   local    subject type, triple and object type in the same graph G (or a literal, or an untyped object)
 *   obj      triple and subject type in G, object type in another graph A
 *   subj     subject type in A, triple in G (object: literal, typed in G, or untyped)
 *   subjobj  subject type in A, triple in G, object type in A2 (both other than G)
 *
 * Together these cover every combination of graphs, so the merged facts (domain, path, range) are those of the
 * merged closure. Counts may be higher where a triple or type statement is repeated in several graphs; they only
 * order things. FROM <g> is not used: the CMEM endpoint expands it to the imports of g, too.
 *
 * Every query starts with a "# sparnatural:<kind> <iri>…" line: it names the query in the query status of CMEM, and
 * the unit tests answer the queries by it.
 * Runs in the browser (window.CmemSparnatural.profile) and in node (module.exports).
 */
(function (root, factory) {
  const sparql = typeof module === 'object' && module.exports ? require('./sparql.js') : root.CmemSparnatural.sparql;
  const api = factory(sparql);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.CmemSparnatural = root.CmemSparnatural || {}).profile = api;
})(typeof self !== 'undefined' ? self : this, function (sparql) {
  'use strict';

  const RDF_TYPE = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
  const LANGSTRING = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#langString>';
  const OWL_IMPORTS = '<http://www.w3.org/2002/07/owl#imports>';
  /** Queries at a time: 4 measured as the sweet spot (1 → 36.6 s, 4 → 16 s, 8 → 14.3 s on 12.9 M triples). */
  const CONCURRENCY = 4;
  const I = sparql.iriRef;
  const header = (kind, ...iris) => `# sparnatural:${kind}${iris.map((x) => ' ' + I(x)).join('')}\n`;
  const DATATYPE = `IF(lang(?o) != "", ${LANGSTRING}, datatype(?o))`;

  /** Runs the task functions with at most `limit` running at once; results in task order. */
  async function runLimited(tasks, limit) {
    const results = new Array(tasks.length);
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const i = next++;
        results[i] = await tasks[i]();
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
  }

  function importsQuery(graphs) {
    return header('imports') + `SELECT ?g ?i WHERE { VALUES ?g { ${graphs.map(I).join(' ')} } GRAPH ?g { ?g ${OWL_IMPORTS} ?i } FILTER(isIRI(?i)) }`;
  }

  /**
   * The readable graphs of the owl:imports closure of `graph`, breadth first, `graph` first. A graph the user cannot
   * read is left out and its imports are not followed (they cannot be read; the endpoint does the same).
   */
  async function importClosure(exec, graph, readable) {
    const out = [];
    let frontier = readable.has(graph) ? [graph] : [];
    const seen = new Set(frontier);
    while (frontier.length) {
      out.push(...frontier);
      const next = [];
      for (const r of sparql.rows(await exec(importsQuery(frontier), { graph: null }))) {
        const i = r.i && r.i.value;
        if (i && !seen.has(i) && readable.has(i)) { seen.add(i); next.push(i); }
      }
      // keep the order of the frontier for a stable result
      const order = new Map(frontier.map((g, k) => [g, k]));
      frontier = next.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    }
    return out;
  }

  function typesQuery(graph) {
    return header('types', graph) + `SELECT ?c (COUNT(DISTINCT ?s) AS ?n) WHERE { GRAPH ${I(graph)} { ?s a ?c } FILTER(isIRI(?c)) } GROUP BY ?c`;
  }
  function sizeQuery(graph) {
    return header('size', graph) + `SELECT (COUNT(*) AS ?n) WHERE { GRAPH ${I(graph)} { ?s ?p ?o } }`;
  }

  /**
   * [{ iri, types: [{ c, n }], typed (type statements), size (triples) }] per graph. The sizes only choose the side a
   * join starts from: a single graph has no joins and is not counted (size 0; 1.7 s for 12.9 M triples).
   */
  async function describeGraphs(exec, graphs) {
    const sized = graphs.length > 1;
    return runLimited(graphs.map((g) => async () => {
      const [t, s] = await Promise.all([exec(typesQuery(g), { graph: null }), sized ? exec(sizeQuery(g), { graph: null }) : null]);
      const types = sparql.rows(t).filter((r) => r.c).map((r) => ({ c: r.c.value, n: Number(r.n && r.n.value) || 0 }));
      const row = s && sparql.rows(s)[0];
      return { iri: g, types, typed: types.reduce((a, x) => a + x.n, 0), size: Number(row && row.n && row.n.value) || 0 };
    }), CONCURRENCY);
  }

  /**
   * The properties of one class, as two queries with the same result columns (?c ?p ?oc ?dt ?n): relations with the
   * classes of their objects, and literals with their datatypes. With `graph`, in that graph only (object classes
   * too); without, in the dataset of the executor. No path restriction: VALUES ?p or FILTER(?p IN …) make GraphDB
   * scan those predicates first (Delikt, 12.9 M triples: 7.5 s without, 21 s with the 57 paths of the ISI shapes).
   */
  function propertiesQueries(classIri, { graph = null } = {}) {
    const c = I(classIri);
    const scoped = (body) => (graph ? `GRAPH ${I(graph)} {\n  ${body}\n  }` : body);
    const head = (kind) => (graph ? header(kind, graph, classIri) : '');
    return [
      `${head('rel')}SELECT ?c ?p ?oc (COUNT(*) AS ?n) WHERE {
  BIND(${c} AS ?c)
  ${scoped(`?s a ?c ; ?p ?o .
  FILTER(!isLiteral(?o) && ?p != ${RDF_TYPE})
  OPTIONAL { ?o a ?oc . FILTER(isIRI(?o) && isIRI(?oc)) }`)}
} GROUP BY ?c ?p ?oc`,
      `${head('lit')}SELECT ?c ?p ?dt (COUNT(*) AS ?n) WHERE {
  BIND(${c} AS ?c)
  ${scoped(`?s a ?c ; ?p ?o .
  FILTER(isLiteral(?o))`)}
  BIND(${DATATYPE} AS ?dt)
} GROUP BY ?c ?p ?dt`,
    ];
  }

  /** Subjects typed in `graph` with objects typed in `other`. */
  function objectQuery(graph, other) {
    return header('obj', graph, other) + `SELECT ?c ?p ?oc (COUNT(*) AS ?n) WHERE {
  GRAPH ${I(graph)} { ?s a ?c ; ?p ?o }
  GRAPH ${I(other)} { ?o a ?oc }
  FILTER(?p != ${RDF_TYPE} && isIRI(?c) && isIRI(?oc))
} GROUP BY ?c ?p ?oc`;
  }

  /**
   * Subjects typed in `typed`, triples in `graph`. `fromGraph`: start from the triples of `graph` (a subquery,
   * evaluated first), for a graph smaller than the type statements of `typed`; else from those type statements.
   */
  function subjectQuery(typed, graph, fromGraph) {
    const objectType = `OPTIONAL { ?o a ?oc . FILTER(isIRI(?o) && isIRI(?oc)) }`;
    const dt = `BIND(IF(isLiteral(?o), ${DATATYPE}, ?unbound) AS ?dt)`;
    return header('subj', typed, graph) + (fromGraph
      ? `SELECT ?c ?p ?oc ?dt (SUM(?k) AS ?n) WHERE {
  { SELECT ?s ?p ?oc ?dt (COUNT(*) AS ?k) WHERE {
      GRAPH ${I(graph)} { ?s ?p ?o ${objectType} }
      FILTER(?p != ${RDF_TYPE})
      ${dt}
    } GROUP BY ?s ?p ?oc ?dt }
  GRAPH ${I(typed)} { ?s a ?c }
  FILTER(isIRI(?c))
} GROUP BY ?c ?p ?oc ?dt`
      : `SELECT ?c ?p ?oc ?dt (COUNT(*) AS ?n) WHERE {
  GRAPH ${I(typed)} { ?s a ?c }
  GRAPH ${I(graph)} { ?s ?p ?o ${objectType} }
  FILTER(?p != ${RDF_TYPE} && isIRI(?c))
  ${dt}
} GROUP BY ?c ?p ?oc ?dt`);
  }

  /** Subjects typed in `typed`, triples in `graph`, objects typed in `objectTyped`. */
  function subjectObjectQuery(typed, graph, objectTyped, fromGraph) {
    return header('subjobj', typed, graph, objectTyped) + (fromGraph
      ? `SELECT ?c ?p ?oc (SUM(?k) AS ?n) WHERE {
  { SELECT ?s ?p ?o (COUNT(*) AS ?k) WHERE { GRAPH ${I(graph)} { ?s ?p ?o } FILTER(isIRI(?o) && ?p != ${RDF_TYPE}) } GROUP BY ?s ?p ?o }
  GRAPH ${I(typed)} { ?s a ?c }
  GRAPH ${I(objectTyped)} { ?o a ?oc }
  FILTER(isIRI(?c) && isIRI(?oc))
} GROUP BY ?c ?p ?oc`
      : `SELECT ?c ?p ?oc (COUNT(*) AS ?n) WHERE {
  GRAPH ${I(typed)} { ?s a ?c }
  GRAPH ${I(graph)} { ?s ?p ?o }
  GRAPH ${I(objectTyped)} { ?o a ?oc }
  FILTER(?p != ${RDF_TYPE} && isIRI(?c) && isIRI(?oc))
} GROUP BY ?c ?p ?oc`);
  }

  /**
   * SPARQL bindings (?c ?p ?oc ?dt ?n, for stats.parseProperties) of the properties of `classes` across `graphs`
   * (from describeGraphs); rows of other paths are dropped when `paths` is given. Largest work first, CONCURRENCY
   * queries at a time.
   */
  async function profileProperties(exec, graphs, { classes, paths = null }) {
    const pathSet = paths ? new Set(paths) : null;
    const out = [];
    const keep = (json) => {
      for (const r of sparql.rows(json)) {
        if (!r.c || !r.p || !classes.has(r.c.value) || (pathSet && !pathSet.has(r.p.value))) continue;
        out.push(r);
      }
      return json;
    };
    const run = (query) => exec(query, { graph: null }).then(keep);
    const withClasses = graphs.filter((g) => g.types.some((t) => classes.has(t.c))); // subject side
    const withTypes = graphs.filter((g) => g.typed > 0); // object side
    const tasks = [];
    for (const g of withClasses) {
      for (const t of g.types) {
        if (!classes.has(t.c)) continue;
        for (const q of propertiesQueries(t.c, { graph: g.iri })) tasks.push({ weight: t.n, run: () => run(q) });
      }
      for (const a of withTypes) if (a.iri !== g.iri) tasks.push({ weight: Math.min(a.typed, g.size), run: () => run(objectQuery(g.iri, a.iri)) });
    }
    for (const a of withClasses) {
      for (const g of graphs) {
        if (g.iri === a.iri || !g.size) continue;
        const fromGraph = g.size < a.typed;
        tasks.push({ weight: Math.min(a.typed, g.size), run: async () => {
          const rows = sparql.rows(await run(subjectQuery(a.iri, g.iri, fromGraph)));
          // relations of these subjects: their objects may be typed in yet another graph
          if (!rows.some((r) => !r.dt && r.p && classes.has(r.c && r.c.value))) return;
          for (const a2 of withTypes) if (a2.iri !== g.iri) await run(subjectObjectQuery(a.iri, g.iri, a2.iri, fromGraph));
        } });
      }
    }
    tasks.sort((x, y) => y.weight - x.weight);
    await runLimited(tasks.map((t) => t.run), CONCURRENCY);
    return out;
  }

  return {
    CONCURRENCY, runLimited, importsQuery, importClosure, typesQuery, sizeQuery, describeGraphs, propertiesQueries,
    objectQuery, subjectQuery, subjectObjectQuery, profileProperties,
  };
});
