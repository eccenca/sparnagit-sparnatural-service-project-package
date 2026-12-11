/*
 * Shapes mode from probes instead of the full property profile.
 *
 * Shapes mode only asks the data whether a property shape's path occurs for its class, and for ranges only where the
 * shape leaves them open. Most property shapes name their range (sh:datatype, or an offered sh:class), so an ASK is
 * enough, and GraphDB stops at the first match; the few others get an exact range query for that class and path.
 * ISI integration graph (11 graphs, 155 property shapes): 38 s for the full profile, 4.8 s for 177 probes, same model.
 * The worst probe is a path that is frequent elsewhere but absent for the class (no early stop; 1.5 s there).
 *
 * The probes run on the dataset of the executor (default-graph-uri: the import closure, as the user may read it).
 * probeShapes returns property statistics in the shape of stats.parseProperties, for exactly what config.buildModel
 * reads in shapes mode: forward(class, path), the object classes or datatypes where the range comes from the data,
 * inverseDomains(class, path), and one datatype of the label paths (hidden label property).
 * Every query starts with "# sparnatural:<kind> <class> <path>" (CMEM query status, unit tests).
 * Runs in the browser (window.CmemSparnatural.probe) and in node (module.exports).
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const sparql = isNode ? require('./sparql.js') : root.CmemSparnatural.sparql;
  const profile = isNode ? require('./profile.js') : root.CmemSparnatural.profile;
  const api = factory(sparql, profile);
  if (isNode) module.exports = api;
  else (root.CmemSparnatural = root.CmemSparnatural || {}).probe = api;
})(typeof self !== 'undefined' ? self : this, function (sparql, profile) {
  'use strict';

  const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const LANGSTRING = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#langString>';
  const DATATYPE = `IF(lang(?o) != "", ${LANGSTRING}, datatype(?o))`;
  const I = sparql.iriRef;
  const header = (kind, cls, path) => `# sparnatural:${kind} ${I(cls)} ${I(path)}\n`;

  /** Does `path` occur for instances of `cls`? */
  function hasQuery(cls, path) {
    return header('has', cls, path) + `ASK { ?s a ${I(cls)} ; ${I(path)} ?o }`;
  }
  /** All object classes and literal datatypes of `path` for `cls`, with counts (exact: no LIMIT). */
  function rangeQuery(cls, path) {
    return header('range', cls, path) + `SELECT ?oc ?dt (COUNT(*) AS ?n) WHERE {
  ?s a ${I(cls)} ; ${I(path)} ?o .
  OPTIONAL { ?o a ?oc . FILTER(isIRI(?o) && isIRI(?oc)) }
  BIND(IF(isLiteral(?o), ${DATATYPE}, ?unbound) AS ?dt)
} GROUP BY ?oc ?dt`;
  }
  /** Classes among `domains` whose instances point to instances of `cls` with `path`; `one`: any one is enough. */
  function domainsQuery(cls, path, domains, one) {
    return header('domains', cls, path) + `SELECT DISTINCT ?d WHERE {
  VALUES ?d { ${domains.map(I).join(' ')} }
  ?x a ?d ; ${I(path)} ?o .
  ?o a ${I(cls)} .
}${one ? ' LIMIT 1' : ''}`;
  }
  /** One datatype of the literal values of the label path `path` for `cls` (none: no labels). */
  function labelTypeQuery(cls, path) {
    return header('labeltype', cls, path) + `SELECT ?dt WHERE {
  ?s a ${I(cls)} ; ${I(path)} ?o .
  FILTER(isLiteral(?o))
  BIND(${DATATYPE} AS ?dt)
} LIMIT 1`;
  }

  /**
   * Property statistics ({ domain, path, count, objectClasses, datatypes }) for the shapes of `focus`
   * (config.shapesFocus: { shapes: applicable shapes, labelPaths }), from probes on the dataset of `graph`.
   * The rules mirror config.buildModel's shapes mode; rdf:type is never a property (as in the statistics).
   */
  async function probeShapes(exec, graph, focus) {
    const offered = [...new Set(focus.shapes.map((s) => s.targetClass))];
    const isOffered = new Set(offered);
    const props = new Map();
    const prop = (domain, path) => {
      const k = domain + ' ' + path;
      if (!props.has(k)) props.set(k, { domain, path, count: 1, objectClasses: [], datatypes: [] });
      return props.get(k);
    };
    const addTo = (list, x) => { if (x && !list.includes(x)) list.push(x); };
    const run = (query) => exec(query, { graph });
    const tasks = [];
    const seen = new Set();
    const once = (key, task) => { if (!seen.has(key)) { seen.add(key); tasks.push(task); } };
    for (const s of focus.shapes) {
      const cls = s.targetClass;
      for (const sp of s.properties) {
        if (sp.path === RDF_TYPE) continue;
        if (sp.inverse) {
          // range: sh:class when offered (any domain proves the relation), else the observed domains
          const one = !!(sp.class && isOffered.has(sp.class));
          once(`domains ${cls} ${sp.path} ${one}`, async () => {
            for (const r of sparql.rows(await run(domainsQuery(cls, sp.path, offered, one)))) {
              if (r.d) addTo(prop(r.d.value, sp.path).objectClasses, cls);
            }
          });
        } else if (sp.class ? isOffered.has(sp.class) : !!sp.datatype) {
          once(`has ${cls} ${sp.path}`, async () => {
            if ((await run(hasQuery(cls, sp.path))).boolean === true) prop(cls, sp.path);
          });
        } else {
          once(`range ${cls} ${sp.path}`, async () => {
            const rows = sparql.rows(await run(rangeQuery(cls, sp.path)));
            if (!rows.length) return;
            const p = prop(cls, sp.path);
            const n = new Map();
            for (const r of rows) {
              addTo(p.objectClasses, r.oc && r.oc.value);
              if (r.dt) n.set(r.dt.value, (n.get(r.dt.value) || 0) + (Number(r.n && r.n.value) || 0));
            }
            // most frequent first, as stats.parseProperties: a literal range takes the first
            for (const dt of [...n.keys()].sort((a, b) => n.get(b) - n.get(a) || a.localeCompare(b))) addTo(p.datatypes, dt);
          });
        }
      }
      // hidden label property: the first label path with values, and a datatype for it
      for (const lp of focus.labelPaths) {
        once(`labeltype ${cls} ${lp}`, async () => {
          const r = sparql.rows(await run(labelTypeQuery(cls, lp)))[0];
          if (r && r.dt) addTo(prop(cls, lp).datatypes, r.dt.value);
        });
      }
    }
    await profile.runLimited(tasks, profile.CONCURRENCY);
    return [...props.values()];
  }

  return { hasQuery, rangeQuery, domainsQuery, labelTypeQuery, probeShapes };
});
