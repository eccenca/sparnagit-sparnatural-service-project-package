/*
 * Store mode: save the built query into the knowledge graph through an update template, and derive a CONSTRUCT
 * that exports what the query found. Generic - the page knows nothing about what the template writes.
 * Runs in the browser (window.CmemSparnatural.store) and in node (module.exports).
 *
 * Parameters (hash or query): store=<IRI of a shui:SparqlUpdate in a shape catalog>, target=<IRI>, optional
 * resource=<IRI> (overwrite and reload this query), json=<property IRI holding the saved query JSON>,
 * provenance=<property IRI linking exported resources to the query>, mint=<IRI prefix for new queries>,
 * reload=true (reload the surrounding page after saving).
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

  // ---- CONSTRUCT ---------------------------------------------------------------------------------

  /** Stands in for a variable a row leaves unbound, so that its branches below match nothing instead of everything. */
  const UNBOUND = 'urn:x-cmem-sparnatural:unbound';

  /**
   * CONSTRUCT over the result rows of the SELECT: for every projected variable its types and literal properties,
   * the direct links between projected variables, and - with provenance and resource - `?v <provenance> <resource>`
   * for every typed resource. Values a row leaves unbound become UNBOUND, which no branch matches: an OPTIONAL
   * that found nothing must not export the whole store. Literal values match no branch either (no subject). The
   * branches are UNIONed, so the cost per row is the sum of what each variable has, not the product.
   */
  function buildConstruct(select, { provenance, resource } = {}) {
    const vars = projectedVariables(select);
    if (!vars.length) throw new Error('The query projects no variable');
    const { prologue, body } = splitPrologue(stripSolutionLimit(select));
    const b = (v) => `?b_${v}`;
    const withProvenance = Boolean(provenance && resource);
    const tmpl = [];
    const branches = [];
    for (const v of vars) {
      tmpl.push(`${b(v)} a ?type_${v} .`);
      tmpl.push(`${b(v)} ?lit_p_${v} ?lit_o_${v} .`);
      if (withProvenance) tmpl.push(`?prov_${v} ${sparql.iriRef(provenance)} ${sparql.iriRef(resource)} .`);
      branches.push(`{ ${b(v)} a ?type_${v} .${withProvenance ? ` BIND(${b(v)} AS ?prov_${v})` : ''} }`);
      branches.push(`{ ${b(v)} ?lit_p_${v} ?lit_o_${v} . FILTER(isLiteral(?lit_o_${v})) }`);
      for (const w of vars) {
        if (w === v) continue;
        tmpl.push(`${b(v)} ?link_${v}_${w} ${b(w)} .`);
        branches.push(`{ ${b(v)} ?link_${v}_${w} ${b(w)} . }`);
      }
    }
    const projection = vars.map((v) => `(COALESCE(?${v}, <${UNBOUND}>) AS ${b(v)})`).join(' ');
    return `${prologue.trim() ? prologue.trim() + '\n' : ''}CONSTRUCT {
  ${tmpl.join('\n  ')}
}
WHERE {
  {
    SELECT ${projection} WHERE {
      {
        ${body.split('\n').join('\n        ')}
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
    isIri, readStoreParams, splitPrologue, projectedVariables, stripSolutionLimit, buildConstruct,
    fillTemplate, templateQuery, savedQuery, firstValue, mintResource, makeUpdater, UPDATE_ENDPOINT, UNBOUND,
  };
});
