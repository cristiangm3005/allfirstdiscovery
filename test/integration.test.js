// Prueba de punta a punta contra PostgreSQL real y un OpenAlex falso.
// Requiere TEST_DATABASE_URL (ver README).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFake } from './fake-apis.js';

const DB = process.env.TEST_DATABASE_URL;
let fake; let server; let base; let mods;

before(async () => {
  if (!DB) return;
  fake = await startFake();
  process.env.DATABASE_URL = DB;
  process.env.OPENALEX_BASE = fake.base;
  process.env.OPENALEX_API_KEY = 'test-key';
  process.env.OPENALEX_MAX_RPS = '1000';
  process.env.CROSSREF_BASE = `${fake.base}/crossref/`;
  process.env.SCHEDULER = 'off';
  const db = await import('../src/db.js');
  await db.q('drop schema public cascade; create schema public;');
  await db.migrate();
  mods = {
    db,
    ingest: await import('../src/ingest.js'),
    server: await import('../src/server.js'),
    config: (await import('../src/config.js')).config,
    oa: await import('../src/openalex.js'),
  };
  const app = mods.server.createApp();
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!DB) return;
  server?.close();
  await fake.close();
  await mods.db.pool.end();
});

const get = async (path, opts) => {
  const r = await fetch(base + path, opts);
  return { status: r.status, body: await r.json() };
};

test('ingesta un día completo siguiendo el cursor y calcula el impacto', { skip: !DB }, async () => {
  const r = await mods.ingest.ingestDate('2026-11-26', { log: () => {} });
  assert.equal(r.works, 5);
  assert.equal(r.pages, 3);
  const cursorCalls = fake.calls.filter((c) => c.startsWith('/works?') && c.includes('cursor='));
  assert.equal(cursorCalls.length, 3);
  assert.ok(cursorCalls.every((c) => c.includes('api_key=test-key')));
  assert.ok(decodeURIComponent(cursorCalls[0]).includes('from_publication_date:2026-11-26,to_publication_date:2026-11-26,type:article|review'));
  await mods.ingest.refreshSources();
  const s = await mods.db.q('select id, impact_tier from sources order by id');
  assert.deepEqual(s.rows, [{ id: 'S11', impact_tier: 'Top 1%' }, { id: 'S22', impact_tier: 'Q4' }]);
  const usage = await mods.db.usageToday();
  assert.ok(usage.find((u) => u.kind === 'list').calls >= 4);
});

test('reintenta ante un 429 por segundo sin perder datos', { skip: !DB }, async () => {
  fake.failNext(2);
  const r = await mods.ingest.ingestDate('2026-11-26', { log: () => {} });
  assert.equal(r.works, 5);
  const n = await mods.db.q('select count(*)::int as n from works');
  assert.equal(n.rows[0].n, 5);
});

test('feed por fecha ordena por impacto y entrega facetas', { skip: !DB }, async () => {
  const { status, body } = await get('/api/feed?date=2026-11-26');
  assert.equal(status, 200);
  assert.equal(body.total, 5);
  assert.equal(body.works[0].source_name, 'Journal of Glaciology');
  assert.equal(body.works[0].impact_tier, 'Top 1%');
  assert.equal(body.works[0].title, 'Rock glacier dynamics study 5', 'misma revista: desempata por citas');
  assert.equal(body.facets.tiers.top, 3);
  assert.equal(body.facets.fields[0].name, 'Earth and Planetary Sciences');
  assert.equal(body.days.length, 7);
  assert.equal(body.days.find((d) => d.date === '2026-11-26').count, 5);
  const top = await get('/api/feed?date=2026-11-26&tier=top');
  assert.equal(top.body.total, 3);
  const bySource = await get('/api/feed?date=2026-11-26&sources=S22');
  assert.equal(bySource.body.total, 2);
  assert.equal(bySource.body.facets.sources.length, 2, 'la faceta de revistas ignora su propio filtro');
});

test('búsqueda local sin acentos y búsqueda en vivo cuando hay pocos resultados', { skip: !DB }, async () => {
  const local = await get('/api/search?q=glacier&live=0');
  assert.equal(local.body.total, 5);
  const before = fake.calls.length;
  const live = await get('/api/search?q=Andean%20water&live=auto');
  assert.equal(live.body.live, true);
  assert.equal(live.body.works[0].title, 'Andean water towers under climate change');
  assert.ok(fake.calls.slice(before).some((c) => c.includes('search=')));
  const usage = await mods.db.usageToday();
  assert.ok(usage.find((u) => u.kind === 'search'));
  const bad = await get('/api/search?q=a');
  assert.equal(bad.status, 400);
});

test('detalle: referencias resueltas y abstract recuperado de Crossref', { skip: !DB }, async () => {
  const d = await get('/api/works/W1005');
  assert.equal(d.status, 200);
  assert.equal(d.body.work.abstract, 'Crossref abstract for paper five.');
  assert.equal(d.body.references.length, 2);
  assert.equal(d.body.references[0].title, 'Referenced paper W9001');
  const again = await get('/api/works/W1005');
  assert.equal(again.body.references.length, 2);
  assert.equal((await get('/api/works/W999999')).status, 404);
  assert.equal((await get('/api/works/DROP')).status, 404);
});

test('texto completo: se descarga una vez, se cachea y respeta la licencia', { skip: !DB }, async () => {
  const f = await get('/api/works/W1001/fulltext');
  assert.equal(f.body.status, 'ok');
  assert.equal(f.body.sections[2].heading, '2.1 Study area');
  assert.equal(f.body.sections[2].kind, 'meth');
  const contentCalls = () => fake.calls.filter((c) => c.startsWith('/CONTENT/')).length;
  assert.equal(contentCalls(), 1);
  await get('/api/works/W1001/fulltext');
  assert.equal(contentCalls(), 1, 'segunda lectura sale de la caché');
  const none = await get('/api/works/W1002/fulltext');
  assert.equal(none.body.status, 'unavailable');
  await mods.db.q("update works set license = 'publisher-specific-oa', has_grobid = true, grobid_url = 'CONTENT/x' where id = 'W1003'");
  const restricted = await get('/api/works/W1003/fulltext');
  assert.equal(restricted.body.status, 'restricted');
});

test('el análisis con IA responde 501 si no hay clave configurada', { skip: !DB }, async () => {
  const r = await fetch(`${base}/api/works/W1001/analysis`, { method: 'POST' });
  assert.equal(r.status, 501);
});

test('corta las llamadas cuando se agota el presupuesto diario', { skip: !DB }, async () => {
  const prev = mods.config.openalex.dailyBudgetUsd;
  mods.config.openalex.dailyBudgetUsd = 0.0001;
  await assert.rejects(() => mods.ingest.ingestDate('2026-11-25', { log: () => {} }), (e) => e.name === 'BudgetError');
  const live = await get('/api/search?q=zzzz%20nothing&live=1');
  assert.equal(live.body.live, false);
  assert.match(live.body.liveError, /presupuesto/);
  mods.config.openalex.dailyBudgetUsd = prev;
});

test('calendario y salud', { skip: !DB }, async () => {
  const c = await get('/api/calendar?month=2026-11');
  assert.equal(c.body.days['2026-11-26'], 5);
  const h = await get('/api/health');
  assert.equal(h.body.ok, true);
  assert.equal(h.body.totalWorks, 6);
});
