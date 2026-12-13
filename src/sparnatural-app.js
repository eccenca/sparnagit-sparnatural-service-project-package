/*
 * Sparnatural page glue: parameters → user → cached or generated config → Sparnatural + Yasr (TableX).
 * Logic lives in lib/*.js (unit-tested); this file wires it to the DOM.
 */
(function () {
  'use strict';

  const CS = window.CmemSparnatural;
  const UI_LANGS = ['en', 'fr']; // languages of Sparnatural's own interface
  const $ = (id) => document.getElementById(id);

  const params = CS.params.readParams(location.search, location.hash, navigator.language);
  const uiLang = UI_LANGS.includes(params.lang) ? params.lang : 'en';
  const exec = CS.sparql.makeExecutor(window.fetch.bind(window));
  const view = currentView();
  const hrefToIri = new Map();
  let lastQuery = '';
  let sparnatural = null;
  let fulltextConf = null; // { index, fields, types } of the GraphDB Lucene connector in the current configuration
  let yasqe = null;
  // store mode (lib/store.js): save the query as a resource described by a node shape; off without store and target
  const storeParams = CS.store.readStoreParams(pageParams());
  const save = CS.store.makeSaver(window.fetch.bind(window));
  let lastQueryJson = null;
  let pendingLoad = null; // saved query JSON, loaded into the builder after its init event

  // ---- surroundings -------------------------------------------------------------------------

  /** Application view id: first path segment of the CMEM page around us (same origin), else "default". */
  function currentView() {
    try {
      const seg = window.parent.location.pathname.split('/').filter(Boolean)[0];
      if (seg && seg !== 'dataintegration' && window.parent !== window) return seg;
    } catch (e) { /* not same origin */ }
    return 'default';
  }

  function adoptCmemTheme() {
    try {
      if (window.parent === window) return;
      CS.theme.copyTokens(window.parent.getComputedStyle(window.parent.document.documentElement), document.documentElement);
    } catch (e) { /* standalone or other origin: CSS fallbacks apply */ }
  }

  async function currentUser() {
    try {
      const res = await fetch('/dataplatform/userinfo', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (res.ok) {
        const u = await res.json();
        return u.uri || u.accountName || null;
      }
    } catch (e) { /* ignore */ }
    return null; // unknown user: the cache is not used (cache.cacheKey returns null)
  }

  /** Page parameters as URLSearchParams: hash wins over query (as in params.readParams). */
  function pageParams() {
    const p = new URLSearchParams(location.search.replace(/^\?/, ''));
    for (const [k, v] of new URLSearchParams(location.hash.replace(/^#/, ''))) p.set(k, v);
    return p;
  }

  // ---- header ---------------------------------------------------------------------------------

  function setStatus(text, busy) {
    const s = $('status');
    s.textContent = text;
    s.classList.toggle('cmem-sn-progress', !!busy);
    $('rebuild').disabled = !!busy;
  }

  function showMessage(text, isError) {
    const m = $('message');
    m.hidden = !text;
    m.textContent = text || '';
    m.className = 'cmem-sn-message' + (isError ? ' error' : '');
  }

  function setHashParams(values) {
    const h = new URLSearchParams(location.hash.replace(/^#/, ''));
    for (const [k, v] of Object.entries(values)) {
      if (v == null) h.delete(k); else h.set(k, v); // explicit values, so they win over ?query parameters
    }
    h.delete('shapes'); // older alias of mode
    location.hash = h.toString(); // hashchange reloads the page
  }

  function setGraphInHash(graph) {
    setHashParams({ graph: graph || '', picker: 'true', mode: params.mode });
  }

  /** Shaped: shapes win (default). Raw: everything found in the data, shapes ignored. */
  function renderModeArea() {
    const area = $('mode-area');
    const label = document.createElement('label');
    label.htmlFor = 'mode-select';
    label.textContent = 'Mode';
    const select = document.createElement('select');
    select.id = 'mode-select';
    select.title = 'Shaped: only what the shapes describe. Raw: every type, relation and value found in the data.';
    select.add(new Option('Shaped', 'shaped'));
    select.add(new Option('Raw (all data)', 'raw'));
    select.value = params.mode;
    select.addEventListener('change', () => setHashParams({ mode: select.value === 'raw' ? 'raw' : 'shaped' }));
    area.append(label, ' ', select);
  }

  async function renderGraphArea() {
    const area = $('graph-area');
    area.textContent = '';
    if (!params.picker) {
      area.innerHTML = '<label>Graph</label> ';
      const name = document.createElement('span');
      name.className = 'cmem-sn-graph';
      name.textContent = params.graph || 'All graphs';
      name.title = params.graph || '';
      area.appendChild(name);
      return;
    }
    // Custom picker: a native <select> uses a proportional font (tree lines can't align) and can't filter.
    area.innerHTML = `<label for="graph-button">Graph</label>
      <span class="cmem-sn-picker">
        <button type="button" id="graph-button" aria-haspopup="listbox" aria-expanded="false"></button>
        <span class="cmem-sn-picker-panel" hidden>
          <input type="search" id="graph-filter" placeholder="Search graphs…" autocomplete="off"
            role="combobox" aria-controls="graph-list" aria-expanded="true" aria-label="Search graphs">
          <ul id="graph-list" role="listbox" aria-label="Graphs" tabindex="-1"></ul>
        </span>
      </span>`;
    const button = $('graph-button');
    const panel = area.querySelector('.cmem-sn-picker-panel');
    const filter = $('graph-filter');
    const listEl = $('graph-list');
    const ALL = { iri: '', title: 'All graphs', prefix: '', depth: 0, parent: -1 };
    let rows = [];
    let shown = [];
    let active = -1;

    const titleOf = (iri) => (iri ? ((rows.find((r) => r.iri === iri) || {}).title || iri) : ALL.title);
    const setButton = () => { button.textContent = titleOf(params.graph); button.title = params.graph || ''; };
    setButton();

    function render() {
      shown = [ALL].concat(CS.graphs.filterTree(rows, filter.value));
      listEl.textContent = '';
      shown.forEach((r, i) => {
        const li = document.createElement('li');
        li.id = 'graph-opt-' + i;
        li.setAttribute('role', 'option');
        if (r.separator) {
          li.className = 'separator';
          li.textContent = 'System graphs';
          li.setAttribute('aria-disabled', 'true');
        } else {
          const tree = document.createElement('span');
          tree.className = 'tree';
          tree.textContent = r.prefix;
          const title = document.createElement('span');
          title.textContent = r.title;
          li.append(tree, title);
          li.title = r.iri;
          if ((r.iri || null) === (params.graph || null)) li.setAttribute('aria-selected', 'true');
          li.addEventListener('mousedown', (ev) => { ev.preventDefault(); choose(r); });
        }
        listEl.appendChild(li);
      });
      if (shown.length === 1 && filter.value) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'No graph matches.';
        listEl.appendChild(li);
      }
      setActive(shown.findIndex((r) => !r.separator && (r.iri || null) === (params.graph || null)));
    }
    function setActive(i) {
      listEl.querySelectorAll('.active').forEach((el) => el.classList.remove('active'));
      active = i;
      const el = i >= 0 ? $('graph-opt-' + i) : null;
      if (el) { el.classList.add('active'); el.scrollIntoView({ block: 'nearest' }); filter.setAttribute('aria-activedescendant', el.id); }
    }
    function move(delta) {
      for (let i = active + delta; i >= 0 && i < shown.length; i += delta) {
        if (!shown[i].separator) { setActive(i); return; }
      }
    }
    function open() {
      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      filter.value = '';
      render();
      filter.focus();
    }
    function close() {
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
    function choose(r) {
      close();
      if ((r.iri || null) !== (params.graph || null)) setGraphInHash(r.iri || null);
    }
    button.addEventListener('click', () => (panel.hidden ? open() : close()));
    filter.addEventListener('input', render);
    filter.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); }
      else if (ev.key === 'Enter') { ev.preventDefault(); if (shown[active] && !shown[active].separator) choose(shown[active]); }
      else if (ev.key === 'Escape') { close(); button.focus(); }
    });
    document.addEventListener('mousedown', (ev) => { if (!panel.hidden && !area.contains(ev.target)) close(); });
    // keyboard: close when focus moves out of the picker (Tab / Shift+Tab)
    area.addEventListener('focusout', (ev) => { if (!panel.hidden && !area.contains(ev.relatedTarget)) close(); });

    try {
      const [res, importsJson] = await Promise.all([
        fetch('/dataplatform/graphs/list', { credentials: 'same-origin', headers: { Accept: 'application/json' } }),
        exec(CS.graphs.importsQuery(), { graph: null }).catch(() => null),
      ]);
      const list = (res.ok ? await res.json() : []).map((g) => ({
        iri: g.iri, title: ((g.label && g.label.title) || g.iri).trim(), system: !!(g.systemResource || g.diProjectGraph || g.projectInternal), // Build project internals count as system graphs
      }));
      rows = CS.graphs.graphTree(list, importsJson ? CS.graphs.parseImports(importsJson) : new Map());
    } catch (e) { /* only "All graphs" */ }
    if (params.graph && !rows.some((r) => r.iri === params.graph)) {
      rows.push({ iri: params.graph, title: params.graph, prefix: '', depth: 0, parent: -1 });
    }
    setButton();
    if (!panel.hidden) render();
  }

  // ---- configuration --------------------------------------------------------------------------

  const STEP_TEXT = {
    classes: 'Reading the types of the graph…',
    properties: 'Reading the properties…',
    labels: 'Reading labels…',
    shapes: 'Reading the shapes…',
  };

  /** IRIs of the graphs the user can read: the per-graph statistics only query those. */
  async function readableGraphs() {
    const res = await fetch('/dataplatform/graphs/list', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return (await res.json()).map((g) => g.iri);
  }

  async function obtainConfig(key, rebuild) {
    if (rebuild) CS.cache.dropCache(safeStorage(), key);
    const cached = CS.cache.readCache(safeStorage(), key, Date.now());
    if (cached) return cached;
    let shapeList = [];
    let note = null;
    // the shapes are read once the classes are known; in shapes mode, the data is only profiled for what they use
    const focus = params.mode === 'raw' ? null : async (classIris) => {
      setStatus(STEP_TEXT.shapes, true);
      ({ shapes: shapeList, note } = await CS.shapes.loadShapesOrNote(exec, classIris, params.lang));
      return CS.config.shapesFocus(shapeList, classIris);
    };
    const st = await CS.stats.collectStats(exec, params.graph, params.lang, (step) => setStatus(STEP_TEXT[step] || step, true),
      { listGraphs: readableGraphs, focus });
    const fulltext = params.fulltext && (await CS.fulltext.detect(exec, params.fulltext)) ? { index: params.fulltext } : null;
    const model = CS.config.buildModel(st, shapeList, { shapes: params.mode === 'raw' ? 'off' : 'auto', fulltext });
    if (fulltext) {
      // field aliases for the expression assist; without them, the assist works without label:/title:/… shortcuts
      try { fulltext.fields = CS.fulltext.parseFields(await exec(CS.fulltext.fieldsQuery(fulltext.index))); } catch (e) { fulltext.fields = {}; }
      fulltext.types = CS.config.typesByLabel(model);
    }
    const entry = { turtle: CS.config.toTurtle(model, uiLang), css: CS.config.depictionCss(model), mode: model.mode,
      fulltext, builtAt: Date.now() };
    if (model.mode !== 'empty' && !note) CS.cache.writeCache(safeStorage(), key, entry, entry.builtAt);
    entry.note = note; // shown, not cached: the next load tries the shapes again
    return entry;
  }

  function safeStorage() {
    try { return window.localStorage; } catch (e) { return null; }
  }

  async function load(rebuild) {
    showMessage('');
    setStatus('Preparing…', true);
    destroyBuilder();
    const user = await currentUser();
    const key = CS.cache.cacheKey({ version: CS.cache.CONFIG_VERSION, user, graph: params.graph, shapes: params.mode, lang: params.lang, fulltext: params.fulltext });
    let entry;
    try {
      entry = await obtainConfig(key, rebuild);
    } catch (err) {
      const d = CS.sparql.describeError(err);
      showMessage(d.text, true);
      if (d.needsLogin) {
        const a = document.createElement('a');
        a.href = '/';
        a.target = '_top';
        a.textContent = ' Sign in';
        $('message').appendChild(a);
      }
      setStatus('', false);
      return;
    }
    if (entry.mode === 'empty') {
      showMessage('No typed resources in this graph.', false);
      setStatus('', false);
      return;
    }
    const time = new Date(entry.builtAt).toLocaleString(params.lang, { dateStyle: 'short', timeStyle: 'short' });
    const from = entry.mode === 'shapes' ? 'from shapes'
      : params.mode === 'raw' ? 'from all data' : 'from data (no shapes for this graph)';
    setStatus(`Configuration ${from}, built ${time}`, false);
    if (entry.note) showMessage(entry.note, false);
    console.info('[sparnatural] configuration mode:', entry.mode);
    applyDepictionCss(entry.css || '');
    fulltextConf = entry.fulltext || null;
    createBuilder(entry.turtle);
  }

  /** Shape/class images (foaf:depiction) as icons, see config.depictionCss. */
  function applyDepictionCss(css) {
    let style = document.getElementById('cmem-sn-depictions');
    if (!style) {
      style = document.createElement('style');
      style.id = 'cmem-sn-depictions';
      document.head.appendChild(style);
    }
    style.textContent = css;
  }

  // ---- Sparnatural and results ----------------------------------------------------------------

  function endpointUrl() {
    return CS.sparql.ENDPOINT + (params.graph ? '?default-graph-uri=' + encodeURIComponent(params.graph) : '');
  }

  function destroyBuilder() {
    assist.close();
    if (sparnatural) sparnatural.remove();
    sparnatural = null;
    lastQuery = '';
    lastQueryJson = null;
    $('result-actions').hidden = true;
    updateSaveButton();
  }

  function createBuilder(turtle) {
    const src = URL.createObjectURL(new Blob([turtle], { type: 'text/turtle' }));
    const el = document.createElement('spar-natural');
    el.setAttribute('src', src);
    el.setAttribute('endpoint', endpointUrl());
    el.setAttribute('lang', uiLang);
    el.setAttribute('defaultLang', params.lang);
    el.setAttribute('queryLang', params.lang);
    el.setAttribute('limit', String(params.limit));
    el.setAttribute('distinct', 'true');
    // Sparnatural's own widgets (value lists, autocomplete, trees) insert result labels into HTML unescaped:
    // run their queries through our executor and neutralise markup in the literal values.
    el.customization = {
      sparqlHandler: {
        executeSparql: (query, callback, errorCallback) => {
          const prepared = CS.fulltext.prepareWidgetQuery(query); // Lucene autocomplete: the typed text as safe prefix query
          if (prepared === null) { callback({ head: { vars: [] }, results: { bindings: [] } }); return; }
          exec(prepared, { graph: params.graph })
            .then((json) => callback(CS.sparql.neutralizeLiterals(json)))
            .catch((err) => { if (errorCallback) errorCallback(err); else console.error('[sparnatural] widget query failed', err); });
        },
      },
    };
    el.addEventListener('init', (e) => {
      for (const p in yasr.plugins) if (yasr.plugins[p].notifyConfiguration) yasr.plugins[p].notifyConfiguration(e.detail.config);
      if (pendingLoad) {
        const q = pendingLoad;
        pendingLoad = null;
        try { el.loadQuery(q); } catch (err) { showMessage('Could not open the saved query: ' + (err && err.message || err), true); }
      }
    });
    el.addEventListener('queryUpdated', (e) => {
      try { lastQuery = el.expandSparql(e.detail.queryString); } catch (err) { lastQuery = e.detail.queryString; }
      if (fulltextConf) lastQuery = CS.fulltext.rewriteQuery(lastQuery, fulltextConf.index, fulltextConf.fields); // "Full text": REGEX -> Lucene
      if (yasqe) yasqe.setValue(lastQuery);
      $('open-in-editor').href = CS.links.queryEditorUrl(view, lastQuery, params.graph);
      $('result-actions').hidden = !lastQuery;
      lastQueryJson = e.detail.queryJson || null;
      updateSaveButton();
      for (const p in yasr.plugins) {
        if (!yasr.plugins[p].notifyQuery) continue;
        // the Map plugin still reads Sparnatural's older query JSON
        yasr.plugins[p].notifyQuery(p === 'Map' ? CS.mapquery.toV13Query(e.detail.queryJson) : e.detail.queryJson);
      }
    });
    el.addEventListener('reset', () => { lastQuery = ''; lastQueryJson = null; $('result-actions').hidden = true; if (yasqe) yasqe.setValue(''); updateSaveButton(); });
    el.addEventListener('submit', () => runQuery(el));
    $('builder').appendChild(el);
    sparnatural = el;
  }

  // ---- store mode -----------------------------------------------------------------------------
  // The query is a resource of the knowledge graph, described by the node shape `store`. It is saved through the
  // resource API of Explore with the user's own session, so the change is validated and versioned (lib/store.js).
  let savedValues = {}; // what the graph held when the query was opened or last saved

  async function readSaved() {
    return CS.store.savedValues(await exec(CS.store.savedQuery(storeParams, storeParams.resource)));
  }

  async function initStore() {
    if (!storeParams) return;
    $('store-area').hidden = false;
    $('store-save').addEventListener('click', saveQuery);
    $('store-label').addEventListener('input', updateSaveButton);
    if (storeParams.resource) {
      try {
        savedValues = await readSaved();
        const label = CS.store.textOf(savedValues, 'http://www.w3.org/2000/01/rdf-schema#label');
        const json = CS.store.textOf(savedValues, storeParams.json);
        if (label) $('store-label').value = label;
        if (json) pendingLoad = JSON.parse(json);
      } catch (err) {
        showMessage('Could not read the saved query: ' + (err && err.message || err), true);
      }
    }
    updateSaveButton();
  }

  function updateSaveButton() {
    if (!storeParams) return;
    $('store-save').disabled = !lastQuery || !$('store-label').value.trim();
  }

  async function saveQuery() {
    $('store-save').disabled = true;
    showMessage('');
    try {
      const resource = storeParams.resource || CS.store.mintResource(storeParams.mint, crypto.randomUUID());
      const values = {
        label: $('store-label').value.trim(),
        select: lastQuery,
        json: JSON.stringify(lastQueryJson || {}),
        construct: CS.store.buildConstruct(lastQuery, { provenance: storeParams.provenance, reference: storeParams.reference, resource }),
      };
      let changes;
      if (storeParams.resource) {
        const current = await readSaved();
        if (!CS.store.sameValues(savedValues, current)) {
          savedValues = current; // the next Save replaces what is there now
          showMessage('This query was changed since you opened it. Save again to overwrite that change, or reload the page to see it.', true);
          return;
        }
        changes = CS.store.updateChanges(storeParams, resource, values, current);
      } else {
        const classIri = CS.store.firstValue(await exec(CS.store.classQuery(storeParams.store)), 'class');
        if (!classIri) throw new Error('no node shape ' + storeParams.store + ' with a target class in a shape catalog you can read');
        changes = CS.store.createChanges(storeParams, resource, classIri, values);
      }
      if (!changes.length) { setStatus('Nothing to save', false); return; }
      await save(storeParams.target, changes);
      if (storeParams.resource) savedValues = await readSaved();
      setStatus('Saved ' + new Date().toLocaleTimeString(params.lang), false);
      if (storeParams.reload) {
        try { window.top.location.reload(); return; } catch (e) { /* other origin: stay */ }
      }
      if (!storeParams.resource) setHashParams({ resource }); // further saves overwrite this query
    } catch (err) {
      showMessage('Saving failed: ' + (err && err.message || err), true);
    } finally {
      updateSaveButton();
    }
  }

  // ---- full-text expression assist ------------------------------------------------------------
  // A panel under the input of "Full text (Lucene)" lines: word completion from the index, field aliases, operator
  // chips and the live hit count (lib/fulltext.js; docs/superpowers/specs/2026-12-11-lucene-expression-assist-design.md).
  // Workaround for the pinned markup: the line is recognised by our criterion label, its type by the label Sparnatural
  // shows for the subject (the markup keeps no IRIs there). Check after a Sparnatural upgrade.
  const assist = createFulltextAssist();

  function createFulltextAssist() {
    const FT = CS.fulltext;
    const OPS = [['AND', 'AND'], ['OR', 'OR'], ['NOT', 'NOT'], ['"', '"…"'], ['(', '( )'], ['*', '*'], ['~', '~']];
    const HINT = 'Lucene: words, AND / OR / NOT, "exact phrase", prefix*, fuzzy~, (groups), field:word';
    const node = (tag, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; return n; };
    const panel = node('div', 'cmem-sn-assist');
    const list = node('ul', 'cmem-sn-assist-words');
    list.id = 'cmem-sn-assist-words';
    list.setAttribute('role', 'listbox');
    const status = node('div', 'cmem-sn-assist-status');
    status.setAttribute('aria-live', 'polite');
    const chips = node('div', 'cmem-sn-assist-chips');
    panel.append(list, status, chips);
    panel.hidden = true;
    panel.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus (and selection) in the input
    document.body.appendChild(panel);

    let input = null; // the full-text input the panel serves
    let line = null; // { label, types } of its line
    let items = [];
    let active = -1;
    let seq = 0;
    let timer = null;

    function lineOf(el) {
      const grp = el.closest('.CriteriaGroup');
      const prop = grp && grp.querySelector(':scope > .ObjectPropertyGroup [data-tippy-content]');
      if (!fulltextConf || !prop || prop.getAttribute('data-tippy-content') !== FT.LABEL) return null;
      const label = ((grp.querySelector(':scope > .StartClassGroup .current .label') || {}).textContent || '').trim();
      return { label, types: (fulltextConf.types || {})[label] || [] };
    }

    function chip(text, title, onClick) {
      const b = node('button');
      b.type = 'button';
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', onClick);
      return b;
    }

    function setValue({ value, cursor }) {
      input.value = value;
      input.focus();
      input.setSelectionRange(cursor, cursor);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function renderChips() {
      chips.replaceChildren(
        ...OPS.map(([op, text]) => chip(text, 'Insert ' + text, () => setValue(FT.insertOperator(input.value, input.selectionStart, input.selectionEnd, op)))),
        ...Object.keys(fulltextConf.fields || {}).map((alias) => chip(alias + ':', 'Search only in ' + alias,
          () => setValue(FT.insertOperator(input.value, input.selectionStart, input.selectionEnd, alias + ':')))));
    }

    function renderItems() {
      list.replaceChildren(...items.map((it, i) => {
        const li = node('li', it.field ? 'field' : '');
        li.id = 'cmem-sn-assist-w' + i;
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(i === active));
        li.textContent = it.word; // snippet text is data: text only, never HTML
        li.addEventListener('click', () => choose(i));
        return li;
      }));
      list.hidden = !items.length;
      if (active >= 0) input.setAttribute('aria-activedescendant', 'cmem-sn-assist-w' + active);
      else input.removeAttribute('aria-activedescendant');
    }

    function place() {
      if (!input || !input.isConnected) { close(); return; }
      const r = input.getBoundingClientRect();
      panel.style.left = (r.left + window.scrollX) + 'px';
      panel.style.top = (r.bottom + window.scrollY + 2) + 'px';
    }

    function open(el, l) {
      if (input !== el) { input = el; items = []; active = -1; renderItems(); }
      line = l;
      input.setAttribute('aria-controls', list.id);
      renderChips();
      panel.hidden = false;
      place();
      schedule();
    }

    function close() {
      clearTimeout(timer);
      seq++;
      panel.hidden = true;
      if (input) input.removeAttribute('aria-activedescendant');
      input = null;
    }

    function choose(i) {
      const it = items[i];
      if (!it || !input) return;
      setValue(FT.applyWord(input.value, input.selectionStart, it.word));
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(update, 250);
    }

    async function words(ctx, conf, types) {
      for (const q of ctx.query === ctx.fallback ? [ctx.query] : [ctx.query, ctx.fallback]) {
        try {
          return FT.wordsFromSnippets(await exec(FT.wordsQuery(conf.index, FT.applyAliases(q, conf.fields), types), { graph: params.graph }), ctx.prefix);
        } catch (e) { /* the expression around the word may not parse yet: try the word alone */ }
      }
      return [];
    }

    async function update() {
      if (!input || !input.isConnected) { close(); return; }
      place();
      const my = ++seq;
      const conf = fulltextConf;
      const value = input.value;
      const pos = input.selectionStart == null ? value.length : input.selectionStart;
      const fieldItems = FT.fieldSuggestions(FT.tokenAtCursor(value, pos), conf.fields).map((w) => ({ word: w, field: true }));
      const ctx = FT.contextQuery(value, pos);
      const expr = value.trim();
      const local = FT.localSyntaxError(expr); // open phrase or group: say so at once, don't ask the server
      // status and words update independently: the count is fast, the words may take longer
      const count = !expr ? Promise.resolve(null) : local ? Promise.resolve({ local })
        : exec(FT.countQuery(conf.index, FT.applyAliases(expr, conf.fields), line.types), { graph: params.graph })
          .then((json) => ({ n: FT.parseCount(json) }), (err) => ({ err }));
      count.then((c) => { if (my === seq) renderStatus(c, ctx && !/[*~]$/.test(value.slice(0, pos))); });
      const found = ctx ? await words(ctx, conf, line.types) : [];
      if (my !== seq) return; // a newer update is on its way
      items = [...fieldItems, ...found.filter((w) => w.word.toLowerCase() !== (ctx ? ctx.prefix.toLowerCase() : ''))];
      active = -1;
      renderItems();
    }

    function renderStatus(c, inWord) {
      status.classList.toggle('error', Boolean(c && (c.err || c.local)));
      if (!c) status.textContent = HINT;
      else if (c.local) status.textContent = c.local;
      else if (c.err) {
        const msg = c.err.message || String(c.err);
        status.textContent = FT.describeError(msg) || 'The expression cannot be checked: ' + msg;
      } else {
        const what = line.label || 'resources';
        const tip = inWord ? ' Pick a word below, or end it with * to search by prefix.' : '';
        status.textContent = c.n === 0 ? `No ${what} matches.${tip}` : `${c.n.toLocaleString(params.lang)} ${what} match.`;
      }
    }

    const builder = $('builder');
    const fulltextInput = (t) => (t && t.matches && t.matches('.search-widget input') ? t : null);
    builder.addEventListener('focusin', (e) => {
      const el = fulltextInput(e.target);
      const l = el && lineOf(el);
      if (l) open(el, l);
    });
    builder.addEventListener('focusout', (e) => { if (e.target === input) close(); });
    builder.addEventListener('input', (e) => { if (e.target === input) schedule(); });
    builder.addEventListener('click', (e) => { if (e.target === input) schedule(); });
    builder.addEventListener('keydown', (e) => {
      if (e.target !== input) return;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length) {
        e.preventDefault();
        const n = items.length; // -1 = no word chosen: Enter and Tab keep their usual meaning
        active = e.key === 'ArrowDown' ? (active + 1 < n ? active + 1 : -1) : (active < 0 ? n - 1 : active - 1);
        renderItems();
      } else if ((e.key === 'Enter' || e.key === 'Tab') && active >= 0) {
        e.preventDefault();
        e.stopPropagation();
        choose(active);
      } else if (e.key === 'Escape') {
        items = [];
        active = -1;
        renderItems();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
        schedule();
      }
    }, true);
    window.addEventListener('resize', () => { if (input) place(); });
    window.addEventListener('scroll', () => { if (input) place(); }, true);
    return { close };
  }

  // Sparnatural's number widget sets min/max but no step, so browsers only accept whole numbers (e.g. not 0.95).
  new MutationObserver(() => {
    for (const input of $('builder').querySelectorAll('input[type="number"]:not([step])')) input.setAttribute('step', 'any');
  }).observe($('builder'), { childList: true, subtree: true });

  function runQuery(el) {
    if (!lastQuery) {
      showMessage('Complete the search first: pick a value or "Any" for the last item.', false);
      el.enablePlayBtn();
      return;
    }
    showMessage('');
    el.disablePlayBtn();
    const started = Date.now();
    // the search itself runs through our executor: raw values for the results table (which escapes them itself)
    exec(lastQuery, { graph: params.graph }).then((result) => {
      try {
        yasr.setResponse({ data: result, contentType: 'application/sparql-results+json', status: 200, executionTime: Date.now() - started });
      } catch (err) {
        console.error('[sparnatural] results display failed', err);
      } finally {
        el.enablePlayBtn(); // never leave the button spinning when a results plugin throws
      }
    }, (err) => {
      const msg = err && err.message ? err.message : String(err);
      showMessage(CS.fulltext.describeError(msg) || 'The search failed: ' + msg, true);
      el.enablePlayBtn();
    });
  }

  Yasr.registerPlugin('TableX', SparnaturalYasguiPlugins.TableX);
  // Map of results with geo:wktLiteral values or lat/long columns (tiles from tile.openstreetmap.org).
  Yasr.registerPlugin('Map', SparnaturalYasguiPlugins.MapPlugin);
  delete Yasr.plugins.table;
  const yasr = new Yasr($('yasr'), { pluginOrder: ['TableX', 'Map', 'response'], defaultPlugin: 'TableX', persistenceId: null });
  const tablex = yasr.plugins.TableX;
  tablex.config.openIriInNewWindow = true;
  tablex.config.lang = params.lang;
  tablex.config.bindingSetAdapter = CS.links.safeBindingSet; // TableX renders label bindings as HTML
  /** First link target (Explore by default) of a resource; remembered for the extra link chips and graph lookup. */
  const resourceHref = (iri) => {
    const href = CS.links.expandLink(params.links[0].template, { view, graph: params.graph, resource: iri }).replace(/'/g, '%27');
    hrefToIri.set(href, iri);
    return href;
  };
  tablex.config.uriHrefAdapter = resourceHref;
  // Workaround for the pinned Map plugin: its popups insert IRIs, labels and values unescaped and link the plain IRI.
  // Ours escape everything and link like the table (the chips below follow as well). Checked by test/links.test.js.
  const mapPlugin = yasr.plugins.Map;
  mapPlugin.createPopUpString = function (binding) {
    return CS.links.mapPopupHtml(binding, { skipDatatypes: this.config.geoDataType || [], hrefFor: resourceHref });
  };

  // Extra link targets: chips after every resource link of the table and of the map popups.
  if (params.links.length > 1) {
    const decorate = () => {
      for (const a of $('yasr').querySelectorAll('a.iri')) {
        if (a.nextElementSibling && a.nextElementSibling.classList.contains('cmem-sn-links')) continue;
        const iri = hrefToIri.get(a.getAttribute('href'));
        if (!iri) continue;
        const span = document.createElement('span');
        span.className = 'cmem-sn-links';
        span.innerHTML = CS.links.linkIconsHtml(iri, params.links, { view, graph: params.graph });
        a.after(span);
      }
    };
    new MutationObserver(decorate).observe($('yasr'), { childList: true, subtree: true });
  }

  // Whole store: Explore and BKE need a graph, so look up one that holds the resource when a link is clicked.
  if (!params.graph) {
    $('yasr').addEventListener('click', async (ev) => {
      const a = ev.target.closest && ev.target.closest('a.iri, a.cmem-sn-link');
      if (!a || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      const isMain = a.classList.contains('iri');
      const main = isMain ? a : a.closest('.cmem-sn-links') && a.closest('.cmem-sn-links').previousElementSibling;
      const iri = main && hrefToIri.get(main.getAttribute('href'));
      const target = isMain ? params.links[0] : params.links.slice(1).find((l) => l.name === a.title);
      if (!iri || !target) return;
      ev.preventDefault();
      const win = window.open('about:blank', '_blank'); // synchronously, so the browser doesn't block it
      const graph = await CS.links.resolveGraph(exec, iri);
      const href = CS.links.expandLink(target.template, { view, graph, resource: iri });
      if (win) {
        win.opener = null;
        win.location.href = href;
      } else {
        window.open(href, '_blank', 'noopener');
      }
    }, true);
  }

  if (params.sparql) {
    $('yasqe').hidden = false;
    yasqe = new Yasqe($('yasqe'), { readOnly: true, persistenceId: null, showQueryButton: false, resizeable: true, editorHeight: '200px' });
  }

  $('rebuild').addEventListener('click', () => load(true));
  window.addEventListener('hashchange', () => location.reload());

  CS.cache.pruneCache(safeStorage(), CS.cache.CONFIG_VERSION, Date.now());
  adoptCmemTheme();
  renderGraphArea();
  renderModeArea();
  initStore().then(() => load(false));
})();
