/*
 * Store mode: save the built query as a resource of the knowledge graph, described by a node shape, and derive a
 * CONSTRUCT that exports what the query found. Saving goes through the resource API of Explore, like its own forms:
 * the shape validates the change, and a graph with a shui:versioningGraph records it. Generic - which class and
 * properties hold the query is configured by the caller.
 * Runs in the browser (window.CmemSparnatural.store) and in node (module.exports).
 *
 * Parameters (hash or query): store=<IRI of a sh:NodeShape in a shape catalog>, target=<graph IRI>, optional
 * resource=<IRI> (overwrite and reload this query), select=, json=, construct=<property IRIs holding the SPARQL, the
 * query JSON and the CONSTRUCT>, link=<property IRI from the target to a new query>, provenance=<property IRI linking
 * exported resources to the query>, reference=<class IRIs, whitespace-separated, whose resources are exported without
 * what points at them>, mint=<IRI prefix for new queries>, reload=true (reload the surrounding page after saving).
 */
(function (root, factory) {
  const sparql = typeof module === 'object' && module.exports ? require('./sparql.js') : root.CmemSparnatural.sparql;
  const api = factory(sparql);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.CmemSparnatural = root.CmemSparnatural || {}).store = api;
})(typeof self !== 'undefined' ? self : this, function (sparql) {
  'use strict';

  const SHUI = 'https://vocab.eccenca.com/shui/';
  const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
  const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
  const SH = 'http://www.w3.org/ns/shacl#';
  const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
  const SHAPES_GRAPH = 'https://vocab.eccenca.com/shacl/';
  const RESOURCE_ENDPOINT = '/dataplatform/api/explore/resource';

  /** Absolute http(s) or urn IRI without characters that IRIREF forbids - safe to write as <iri>. */
  function isIri(s) {
    return typeof s === 'string' && /^(https?:\/\/|urn:)[^\s<>"{}|^`\\]+$/.test(s);
  }

  /** Store-mode parameters, or null when store mode is off (store or target missing or invalid). */
  function readStoreParams(p) {
    const iri = (k) => (isIri(p.get(k)) ? p.get(k) : null);
    const storeIri = iri('store');
    const target = iri('target');
    if (!storeIri || !target) return null;
    return {
      store: storeIri,
      target,
      resource: iri('resource'),
      select: iri('select'),
      json: iri('json'),
      construct: iri('construct'),
      link: iri('link'),
      provenance: iri('provenance'),
      reference: (p.get('reference') || '').split(/\s+/).filter(isIri),
      mint: iri('mint') || target + 'query/',
      reload: p.get('reload') === 'true' || p.get('reload') === '1',
    };
  }

  // ---- SELECT analysis ---------------------------------------------------------------------------

  /** Leading PREFIX/BASE declarations and the rest of the query. */
  function splitPrologue(query) {
    const m = String(query).match(/^(\s*(?:(?:PREFIX\s+[^\s:]*:\s*<[^>]*>|BASE\s*<[^>]*>)\s*)*)/i);
    const prologue = m ? m[1] : '';
    return { prologue, body: String(query).slice(prologue.length).trim() };
  }

  /** Names (without ?) of the variables a SELECT projects; for SELECT * every variable of the query. */
  function projectedVariables(query) {
    const { body } = splitPrologue(query);
    const m = body.match(/^SELECT\s+(?:DISTINCT\s+|REDUCED\s+)?([\s\S]*?)\s*(?:FROM\b|WHERE\b|\{)/i);
    if (!m) throw new Error('Not a SELECT query');
    const projection = m[1].trim();
    const unique = (xs) => [...new Set(xs)];
    if (projection === '*') return unique([...body.matchAll(/[?$]([A-Za-z0-9_]+)/g)].map((x) => x[1]));
    // (expr AS ?x) contributes ?x only
    const aliased = [...projection.matchAll(/\bAS\s+[?$]([A-Za-z0-9_]+)\s*\)/gi)].map((x) => x[1]);
    const plain = [...projection.replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, ' ').matchAll(/[?$]([A-Za-z0-9_]+)/g)].map((x) => x[1]);
    // keep the projection order: walk the original text
    const order = [...projection.matchAll(/[?$]([A-Za-z0-9_]+)/g)].map((x) => x[1]);
    const wanted = new Set([...plain, ...aliased]);
    return unique(order.filter((v) => wanted.has(v)));
  }

  /** The query without a trailing LIMIT / OFFSET (the preview limit must not cut the exported data). */
  function stripSolutionLimit(query) {
    return String(query).replace(/\s*(?:(?:LIMIT|OFFSET)\s+\d+\s*)+$/i, '');
  }

  const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  const AGGREGATE = /\bGROUP\s+BY\b|\(\s*(?:COUNT|SUM|AVG|MIN|MAX|SAMPLE|GROUP_CONCAT)\s*\(/i;

  /** prefix -> namespace of the PREFIX declarations. */
  function prefixes(query) {
    const out = {};
    for (const m of splitPrologue(query).prologue.matchAll(/PREFIX\s+([^\s:]*):\s*<([^>]*)>/gi)) out[m[1]] = m[2];
    return out;
  }

  /** The query after its projection (from WHERE / FROM / the first brace on). */
  function whereClause(query) {
    const { body } = splitPrologue(query);
    const m = body.match(/^SELECT\s+(?:DISTINCT\s+|REDUCED\s+)?[\s\S]*?\s*((?:FROM\b|WHERE\b|\{)[\s\S]*)$/i);
    if (!m) throw new Error('Not a SELECT query');
    return m[1];
  }

  /** Names of all variables used in the WHERE clause, in order of appearance. */
  function whereVariables(query) {
    return [...new Set([...whereClause(query).matchAll(/[?$]([A-Za-z0-9_]+)/g)].map((x) => x[1]))];
  }

  /**
   * Class IRIs per variable from the type patterns of the WHERE clause (`?v rdf:type <C>`, `?v a ex:C`), as the
   * query builder writes them: one per variable it offers as a resource.
   */
  function classesByVariable(query) {
    const pre = prefixes(query);
    const out = {};
    const re = /[?$]([A-Za-z0-9_]+)\s+(?:a|rdf:type|<http:\/\/www\.w3\.org\/1999\/02\/22-rdf-syntax-ns#type>)\s+(<[^>\s]+>|[A-Za-z][\w-]*(?:\.[\w-]+)*:[\w-]*(?:\.[\w-]+)*)/g;
    for (const m of whereClause(query).matchAll(re)) {
      let iri = m[2];
      if (iri.startsWith('<')) iri = iri.slice(1, -1);
      else {
        const [p, local] = iri.split(':');
        if (!(p in pre)) continue;
        iri = pre[p] + local;
      }
      (out[m[1]] = out[m[1]] || []).push(iri);
    }
    for (const v of Object.keys(out)) out[v] = [...new Set(out[v])];
    return out;
  }

  // ---- CONSTRUCT ---------------------------------------------------------------------------------

  /** Stands in for a variable a row leaves unbound, so that its branches below match nothing instead of everything. */
  const UNBOUND = 'urn:x-cmem-sparnatural:unbound';

  /**
   * CONSTRUCT that exports what the SELECT finds, for a table per class downstream (e.g. PostgreSQL). The query
   * selects the resources; what is analysed about them later is not its concern, so for every variable of the WHERE
   * clause - hidden ones included, unless the query aggregates, then its projection - it exports the resource's
   * symmetric concise bounded description:
   * - the class the query selected it by, as a fixed triple (`?v a <C>`), whatever the data says,
   * - every statement about it (`?v ?p ?o`) and every statement pointing at it (`?s ?p ?v`),
   * - the types of the resources at the other end, so that every link ends in a resource with a class,
   * - with provenance and resource, `?v <provenance> <resource>`.
   * A resource of a reference class (a municipality, a code) is exported without the statements pointing at it:
   * everything in the data points there, so they would add resources the query never selected.
   * Blank nodes are not supported: one step is the whole description only where the data has none, and a blank
   * node at the other end is neither followed nor typed.
   * The SELECT runs without its result limit as a subquery. Values a row leaves unbound become UNBOUND, which no
   * branch matches (an empty OPTIONAL must not export the whole store). The branches are UNIONed - the cost per row
   * is the sum of what each variable has, not the product - and the empty branch makes every row count once, so the
   * class and provenance triples are written for every resource found.
   */
  function buildConstruct(select, { provenance, resource, reference = [] } = {}) {
    const aggregate = AGGREGATE.test(splitPrologue(select).body);
    const vars = aggregate ? projectedVariables(select) : whereVariables(select);
    if (!vars.length) throw new Error('The query uses no variable');
    const classes = classesByVariable(select);
    const { prologue, body } = splitPrologue(stripSolutionLimit(select));
    // all variables of the WHERE clause visible to the subquery, hidden ones included
    const inner = aggregate ? body : body.replace(/^SELECT\s+(?:DISTINCT\s+|REDUCED\s+)?[\s\S]*?\s*(?=FROM\b|WHERE\b|\{)/i, `SELECT DISTINCT ${vars.map((v) => '?' + v).join(' ')} `);
    const type = sparql.iriRef(RDF_TYPE);
    const b = (v) => `?b_${v}`;
    const r = (v) => `?r_${v}`;
    const withProvenance = Boolean(provenance && resource);
    const tmpl = [];
    const branches = ['{ }'];
    for (const v of vars) {
      const known = classes[v] && classes[v].length === 1 ? classes[v][0] : null;
      if (known) tmpl.push(`${r(v)} a ${sparql.iriRef(known)} .`);
      if (withProvenance) tmpl.push(`${r(v)} ${sparql.iriRef(provenance)} ${sparql.iriRef(resource)} .`);
      tmpl.push(`${b(v)} ?out_p_${v} ?out_o_${v} .`, `?out_o_${v} a ?out_t_${v} .`);
      // the class an rdf:type statement points at is no resource of the result
      branches.push(`{ ${b(v)} ?out_p_${v} ?out_o_${v} . OPTIONAL { ?out_o_${v} a ?out_t_${v} . FILTER(?out_p_${v} != ${type}) } }`);
      if ((classes[v] || []).some((c) => reference.includes(c))) continue;
      tmpl.push(`?in_s_${v} ?in_p_${v} ${b(v)} .`, `?in_s_${v} a ?in_t_${v} .`);
      branches.push(`{ ?in_s_${v} ?in_p_${v} ${b(v)} . OPTIONAL { ?in_s_${v} a ?in_t_${v} . } }`);
    }
    // ?b_v: the value or UNBOUND (for the branches); ?r_v: the value if it is a resource, else unbound (for the fixed
    // class and provenance triples, which CONSTRUCT skips where a variable is unbound)
    const projection = vars.map((v) => `(COALESCE(?${v}, <${UNBOUND}>) AS ${b(v)}) (IF(isIRI(?${v}), ?${v}, ?unbound_) AS ${r(v)})`).join('\n      ');
    return `${prologue.trim() ? prologue.trim() + '\n' : ''}CONSTRUCT {
  ${tmpl.join('\n  ')}
}
WHERE {
  {
    SELECT
      ${projection}
    WHERE {
      {
        ${inner.split('\n').join('\n        ')}
      }
    }
  }
  ${branches.join('\n  UNION ')}
}`;
  }

  // ---- saved query -----------------------------------------------------------------------------

  /** The class a node shape describes - only from a graph typed shui:ShapeCatalog, where few may write. */
  function classQuery(shapeIri) {
    return `SELECT ?class WHERE {
  GRAPH ?catalog {
    ?catalog a <${SHUI}ShapeCatalog> .
    ${sparql.iriRef(shapeIri)} a <${SH}NodeShape> ;
      <${SH}targetClass> ?class .
  }
}
LIMIT 1`;
  }

  /** The configured properties with the name of the value each one holds. */
  function properties({ select, json, construct }) {
    return [['label', RDFS_LABEL], ['select', select], ['json', json], ['construct', construct]].filter(([, p]) => p);
  }

  /** Label and configured properties of the query resource in the target graph. */
  function savedQuery(params, resource) {
    return `SELECT ?p ?o WHERE {
  GRAPH ${sparql.iriRef(params.target)} {
    ${sparql.iriRef(resource)} ?p ?o .
    VALUES ?p { ${properties(params).map(([, p]) => sparql.iriRef(p)).join(' ')} }
  }
}`;
  }

  function firstValue(json, name) {
    const b = json && json.results && json.results.bindings && json.results.bindings[0];
    return b && b[name] ? b[name].value : null;
  }

  const textTerm = (value) => ({ termType: 'LITERAL', literal: { value, datatype: XSD_STRING } });
  const iriTerm = (resource) => ({ termType: 'RESOURCE', resource });

  /** A value of a SPARQL result as a term of the resource API. */
  function term(o) {
    if (o.type === 'uri') return iriTerm(o.value);
    const lang = o['xml:lang'];
    if (lang) return { termType: 'LITERAL', literal: { value: o.value, lang, datatype: RDF + 'langString' } };
    return { termType: 'LITERAL', literal: { value: o.value, datatype: o.datatype || XSD_STRING } };
  }

  /** Result of savedQuery as property IRI -> terms. */
  function savedValues(json) {
    const out = {};
    for (const b of json.results.bindings) (out[b.p.value] = out[b.p.value] || []).push(term(b.o));
    return out;
  }

  /** Text of the first value of a property, or null. */
  function textOf(saved, property) {
    const t = property && saved[property] && saved[property][0];
    return t && t.literal ? t.literal.value : null;
  }

  /** Whether two results of savedValues hold the same values - if not, somebody else saved in between. */
  function sameValues(a, b) {
    const key = (v) => JSON.stringify(Object.keys(v).sort().map((p) => [p, v[p].map((t) => JSON.stringify(t)).sort()]));
    return key(a) === key(b);
  }

  function mintResource(prefix, uuid) {
    return prefix + uuid;
  }

  // ---- change set ------------------------------------------------------------------------------
  // Values are addressed by propertyIri, not by propertyShapeIri: the API refuses changes through a property shape
  // with shui:readOnly, and a form may well protect what only this page should write. The node shape still validates.

  /**
   * Changes that create the query and link it from the target. newResource stays false although the query is new:
   * with true the server mints its own IRI, and the CONSTRUCT would name another one.
   */
  function createChanges(params, resource, classIri, values) {
    const changes = [{
      resource,
      newResource: false,
      nodeShapeIris: [params.store],
      valueChanges: [
        { propertyIri: RDF + 'type', inserts: [iriTerm(classIri)] },
        ...properties(params).map(([name, p]) => ({ propertyIri: p, inserts: [textTerm(values[name])] })),
      ],
    }];
    // no node shape: the link is no reason to validate the whole target, which may be incomplete
    if (params.link) changes.push({ resource: params.target, newResource: false, nodeShapeIris: [], valueChanges: [{ propertyIri: params.link, inserts: [iriTerm(resource)] }] });
    return changes;
  }

  /** Changes that replace the saved values that differ; empty when none does. */
  function updateChanges(params, resource, values, saved) {
    const valueChanges = [];
    for (const [name, p] of properties(params)) {
      const old = saved[p] || [];
      if (old.length === 1 && textOf(saved, p) === values[name]) continue;
      const change = { propertyIri: p, inserts: [textTerm(values[name])] };
      if (old.length) Object.assign(change, { deletes: old, deleteGraphIri: params.target });
      valueChanges.push(change);
    }
    return valueChanges.length ? [{ resource, newResource: false, nodeShapeIris: [params.store], valueChanges }] : [];
  }

  /** Returns save(graph, changes) -> Promise; runs with the session of the signed-in user. */
  function makeSaver(fetchFn, endpoint = RESOURCE_ENDPOINT) {
    return async function save(graph, changes) {
      const res = await fetchFn(`${endpoint}?${new URLSearchParams({ contextGraph: graph, shapeGraph: SHAPES_GRAPH })}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ changes }),
      });
      if (!res.ok) {
        let msg = '';
        try { msg = await res.text(); } catch (e) { /* ignore */ }
        try { msg = JSON.parse(msg).detail || msg; } catch (e) { /* not JSON */ }
        throw new sparql.SparqlError(res.status, `HTTP ${res.status}${msg ? ': ' + msg.slice(0, 500) : ''}`);
      }
    };
  }

  return {
    isIri, readStoreParams, splitPrologue, projectedVariables, whereVariables, classesByVariable, stripSolutionLimit, buildConstruct,
    classQuery, savedQuery, savedValues, textOf, sameValues, firstValue, mintResource, createChanges, updateChanges, makeSaver, UNBOUND,
  };
});
