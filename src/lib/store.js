/*
 * Store mode: save the built query into the knowledge graph through an update template, and derive a CONSTRUCT
 * that exports what the query found. Generic - the page knows nothing about what the template writes.
 * Runs in the browser (window.CmemSparnatural.store) and in node (module.exports).
 *
 * Parameters (hash or query): store=<IRI of a shui:SparqlUpdate in a shape catalog>, target=<IRI>, optional
 * resource=<IRI> (overwrite and reload this query), json=<property IRI holding the saved query JSON>,
 * provenance=<property IRI linking exported resources to the query>, reference=<class IRIs, whitespace-separated,
 * whose resources are exported without what points at them>, mint=<IRI prefix for new queries>, reload=true (reload the surrounding page after saving).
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
  const UPDATE_ENDPOINT = '/dataplatform/proxy/default/update';
  const IRI_PLACEHOLDERS = new Set(['target', 'resource']);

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
      json: iri('json'),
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

  // ---- template ----------------------------------------------------------------------------------

  /**
   * Fills {{name}} placeholders: target and resource as <IRI> (validated), everything else as an escaped string
   * literal (the template may append @lang or ^^datatype). An unknown placeholder is an error, not left in place.
   */
  function fillTemplate(template, values) {
    return String(template).replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (all, name) => {
      if (!(name in values) || values[name] === undefined || values[name] === null) throw new Error(`No value for placeholder {{${name}}}`);
      if (IRI_PLACEHOLDERS.has(name)) {
        if (!isIri(values[name])) throw new Error(`{{${name}}} is not an IRI`);
        return sparql.iriRef(values[name]);
      }
      return sparql.stringLiteral(values[name]);
    });
  }

  /** The text of an update template - only from a graph typed shui:ShapeCatalog, where few may write. */
  function templateQuery(storeIri) {
    return `SELECT ?text WHERE {
  GRAPH ?catalog {
    ?catalog a <${SHUI}ShapeCatalog> .
    ${sparql.iriRef(storeIri)} a <${SHUI}SparqlUpdate> ;
      <${SHUI}queryText> ?text .
  }
}
LIMIT 1`;
  }

  /** Saved JSON (when a json property is given) and label of the query resource in the target graph. */
  function savedQuery({ target, resource, json }) {
    const r = sparql.iriRef(resource);
    return `SELECT ?json ?label WHERE {
  GRAPH ${sparql.iriRef(target)} {
    ${json ? `OPTIONAL { ${r} ${sparql.iriRef(json)} ?json . }` : ''}
    OPTIONAL { ${r} <${RDFS_LABEL}> ?label . }
  }
}
LIMIT 1`;
  }

  function firstValue(json, name) {
    const b = json && json.results && json.results.bindings && json.results.bindings[0];
    return b && b[name] ? b[name].value : null;
  }

  function mintResource(prefix, uuid) {
    return prefix + uuid;
  }

  /** Returns update(text) -> Promise; runs with the session of the signed-in user. */
  function makeUpdater(fetchFn, endpoint = UPDATE_ENDPOINT) {
    return async function update(text) {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ update: text }),
      });
      if (!res.ok) {
        let msg = '';
        try { msg = await res.text(); } catch (e) { /* ignore */ }
        throw new sparql.SparqlError(res.status, `HTTP ${res.status}${msg ? ': ' + msg.slice(0, 300) : ''}`);
      }
    };
  }

  return {
    isIri, readStoreParams, splitPrologue, projectedVariables, whereVariables, classesByVariable, stripSolutionLimit, buildConstruct,
    fillTemplate, templateQuery, savedQuery, firstValue, mintResource, makeUpdater, UPDATE_ENDPOINT, UNBOUND,
  };
});
