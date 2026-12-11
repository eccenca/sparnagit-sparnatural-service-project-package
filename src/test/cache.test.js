'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cache = require('../lib/cache.js');

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k),
    get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null, _m: m,
  };
}
const throwing = (name) => () => { const e = new Error('nope'); e.name = name; throw e; };
const base = { version: 'v1', user: 'http://u/1', graph: 'http://g/', shapes: 'auto', lang: 'en', fulltext: 'cmembaseindex' };
const entry = { turtle: '@prefix x: <y> .', builtAt: 1000, mode: 'shapes' };

test('write then read within 24h returns the entry; expired returns null', () => {
  const s = memoryStorage();
  const key = cache.cacheKey(base);
  assert.equal(cache.writeCache(s, key, entry, 1000), true);
  assert.deepEqual(cache.readCache(s, key, 1000 + cache.MAX_AGE_MS), entry);
  assert.equal(cache.readCache(s, key, 1000 + cache.MAX_AGE_MS + 1), null);
});

test('keys differ by version, user, graph, shapes, lang and full-text index', () => {
  const k = cache.cacheKey(base);
  for (const change of [{ version: 'v2' }, { user: 'http://u/2' }, { graph: null }, { shapes: 'off' }, { lang: 'de' }, { fulltext: null }]) {
    assert.notEqual(cache.cacheKey({ ...base, ...change }), k, JSON.stringify(change));
  }
  assert.ok(cache.cacheKey({ ...base, graph: null }).includes('"store"'));
});

test('dropCache removes the entry', () => {
  const s = memoryStorage();
  const key = cache.cacheKey(base);
  cache.writeCache(s, key, entry, 1000);
  cache.dropCache(s, key);
  assert.equal(cache.readCache(s, key, 1000), null);
});

test('unparsable entries read as null', () => {
  const s = memoryStorage();
  s.setItem('k', '{not json');
  assert.equal(cache.readCache(s, 'k', 0), null);
});

test('full storage: writeCache returns false', () => {
  const s = memoryStorage();
  s.setItem = throwing('QuotaExceededError');
  assert.equal(cache.writeCache(s, 'k', entry, 1000), false);
});

test('storage that always throws, or no storage: no exceptions', () => {
  const s = { getItem: throwing('SecurityError'), setItem: throwing('SecurityError'), removeItem: throwing('SecurityError') };
  assert.equal(cache.readCache(s, 'k', 0), null);
  assert.equal(cache.writeCache(s, 'k', entry, 0), false);
  assert.doesNotThrow(() => cache.dropCache(s, 'k'));
  assert.equal(cache.readCache(null, 'k', 0), null);
  assert.equal(cache.writeCache(undefined, 'k', entry, 0), false);
});

test('cache keeps the depiction CSS with the configuration', () => {
  const s = memoryStorage();
  cache.writeCache(s, 'k', { ...entry, css: '.x{}' }, 1000);
  assert.equal(cache.readCache(s, 'k', 1000).css, '.x{}');
});

test('cache keeps the full-text index of the configuration (the query rewrite needs it after a cached load)', () => {
  const s = memoryStorage();
  const fulltext = { index: 'cmembaseindex', fields: { label: 'I2label' }, types: { Waffe: ['http://x/Waffe'] } };
  cache.writeCache(s, 'k', { ...entry, fulltext }, 1000);
  assert.deepEqual(cache.readCache(s, 'k', 1000).fulltext, fulltext);
  cache.writeCache(s, 'k2', entry, 1000);
  assert.equal(cache.readCache(s, 'k2', 1000).fulltext, undefined);
});

test('unknown user: no cache key, and reading or writing without a key does nothing', () => {
  const s = memoryStorage();
  assert.equal(cache.cacheKey({ ...base, user: null }), null);
  assert.equal(cache.writeCache(s, null, entry, 1000), false);
  assert.equal(cache.readCache(s, null, 1000), null);
  assert.equal(s._m.size, 0);
});

test('pruneCache removes expired entries and entries of other versions, keeps the rest and foreign keys', () => {
  const s = memoryStorage();
  const fresh = cache.cacheKey(base);
  const old = cache.cacheKey({ ...base, version: 'v0' });
  const expired = cache.cacheKey({ ...base, graph: 'http://g/2' });
  cache.writeCache(s, fresh, entry, 1000);
  cache.writeCache(s, old, entry, 1000);
  cache.writeCache(s, expired, entry, 1000 - cache.MAX_AGE_MS - 10);
  s.setItem('workspace', 'cmem');
  cache.pruneCache(s, 'v1', 1000);
  assert.deepEqual([...s._m.keys()].sort(), [fresh, 'workspace'].sort());
});

test('full storage: writeCache drops the other cache entries and retries once', () => {
  const s = memoryStorage();
  cache.writeCache(s, cache.cacheKey({ ...base, graph: 'http://g/old' }), entry, 1000);
  const set = s.setItem;
  let failures = 1;
  s.setItem = (k, v) => { if (failures-- > 0) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; } set(k, v); };
  const key = cache.cacheKey(base);
  assert.equal(cache.writeCache(s, key, entry, 1000), true);
  assert.deepEqual([...s._m.keys()], [key]);
});

// The cache outlives releases: its key carries CONFIG_VERSION, not the build id. Whatever shapes a cached entry
// (the code below) must bump it, or users keep configurations of the old code for up to MAX_AGE_MS.
const CONFIG_CODE = ['lib/sparql.js', 'lib/profile.js', 'lib/stats.js', 'lib/shapes.js', 'lib/fulltext.js', 'lib/config.js'];
const RECORDED = { version: 1, sha256: 'dc70f7764a1650c149360a57a43dbe63499a7153347bc5cb3a25693173badb4b' };

function configCodeHash() {
  const crypto = require('node:crypto');
  const fs = require('node:fs');
  const path = require('node:path');
  const h = crypto.createHash('sha256');
  for (const f of CONFIG_CODE) h.update(fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n'));
  const app = fs.readFileSync(path.join(__dirname, '..', 'sparnatural-app.js'), 'utf8').replace(/\r\n/g, '\n');
  const obtain = app.match(/\n  async function obtainConfig\([\s\S]*?\n  }\n/);
  assert.ok(obtain, 'obtainConfig not found in sparnatural-app.js');
  h.update(obtain[0]);
  return h.digest('hex');
}

test('CONFIG_VERSION: bumped whenever the code that builds a cached configuration changes', () => {
  assert.equal(typeof cache.CONFIG_VERSION, 'number');
  assert.equal(cache.CONFIG_VERSION, RECORDED.version, 'CONFIG_VERSION changed: record the new version and hash in this test');
  assert.equal(configCodeHash(), RECORDED.sha256,
    `The configuration code changed (${CONFIG_CODE.join(', ')}, obtainConfig). If cached configurations of the old code `
    + `are wrong now, bump CONFIG_VERSION in lib/cache.js; then record version and hash ${configCodeHash()} here.`);
});
