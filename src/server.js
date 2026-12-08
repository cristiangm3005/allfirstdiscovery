import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { q, pool, migrate, upsertWorks, usageToday } from './db.js';
import { searchWorks, BudgetError } from './openalex.js';
import { getFulltext, backfillAbstract, resolveReferences } from './fulltext.js';
import { getAnalysis, analysisEnabled } from './analysis.js';
import { refreshSources, ingestWindow } from './ingest.js';
import { startScheduler } from './scheduler.js';
import { authRouter } from './auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^W\d+$/i;

const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 50) : []);
const clampInt = (v, d, min, max) => Math.min(max, Math.max(min, Number.parseInt(v, 10) || d));

function serialize(r) {
  return {
    id: r.id,
    doi: r.doi,
    title: r.title,
    abstract: config.showAbstracts ? r.abstract : null,
    publication_date: r.publication_date,
    type: r.type,
    language: r.language,
    source_id: r.source_id,
    source_name: r.source_name,
    impact_tier: r.impact_tier || null,
    authors: r.authors,
    topic: r.topic,
    topic_field: r.topic_field,
    topic_subfield: r.topic_subfield,
    keywords: r.keywords,
    cited_by_count: r.cited_by_count,
    referenced_works_count: (r.referenced_works || []).length,
    is_oa: r.is_oa,
    oa_status: r.oa_status,
    oa_url: r.oa_url,
    pdf_url: r.pdf_url,
    landing_url: r.landing_url,
    license: r.license,
    fulltext_possible: !!(r.has_grobid && (!config.fulltext.requireCC || /^cc|public-domain|^pd/i.test(r.license || ''))),
  };
}

/** Construye el WHERE común para feed y búsqueda. */
function buildWhere({ date, sources, fields, tier, query }) {
  const where = [];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (date) where.push(`w.publication_date = ${p(date)}`);
  if (sources?.length) where.push(`w.source_id = any(${p(sources)})`);
  if (fields?.length) where.push(`w.topic_field = any(${p(fields)})`);
  if (tier === 'top') where.push(`s.impact_tier = 'Top 1%'`);
  if (tier === 'q1') where.push(`s.impact_tier in ('Top 1%','Q1')`);
  let rank = null;
  if (query) {
    const ph = p(query);
    where.push(`w.search @@ websearch_to_tsquery('simple', afd_unaccent(${ph}))`);
    rank = `ts_rank_cd(w.search, websearch_to_tsquery('simple', afd_unaccent(${ph})))`;
  }
  return { sql: where.length ? `where ${where.join(' and ')}` : '', params, rank };
}

async function facetsFor(filters) {
  // Las facetas ignoran su propio filtro para que el usuario pueda seguir sumando opciones.
  const base = (omit) => buildWhere({ ...filters, [omit]: undefined });
  const fS = base('sources');
  const fF = base('fields');
  const fT = base('tier');
  const [src, fld, tiers] = await Promise.all([
    q(`select w.source_id as id, max(w.source_name) as name, max(s.impact_tier) as tier,
              max(coalesce(s.impact_percentile, -1)) as pct, count(*)::int as count
       from works w left join sources s on s.id = w.source_id ${fS.sql} ${fS.sql ? 'and' : 'where'} w.source_id is not null
       group by w.source_id order by pct desc, count desc limit 30`, fS.params),
    q(`select w.topic_field as name, count(*)::int as count from works w left join sources s on s.id = w.source_id
       ${fF.sql} ${fF.sql ? 'and' : 'where'} w.topic_field is not null group by w.topic_field order by count desc limit 30`, fF.params),
    q(`select count(*)::int as all,
              count(*) filter (where s.impact_tier in ('Top 1%','Q1'))::int as q1,
              count(*) filter (where s.impact_tier = 'Top 1%')::int as top
       from works w left join sources s on s.id = w.source_id ${fT.sql}`, fT.params),
  ]);
  return {
    sources: src.rows.map(({ pct, ...r }) => r),
    fields: fld.rows,
    tiers: tiers.rows[0],
  };
}

async function listWorks(filters, { limit, offset, sort }) {
  const w = buildWhere(filters);
  const order = w.rank && sort !== 'impact'
    ? `${w.rank} * (1 + coalesce(s.impact_percentile, 0)) desc`
    : sort === 'cited'
      ? 'w.cited_by_count desc'
      : 'coalesce(s.impact_percentile, -1) desc, w.cited_by_count desc';
  const r = await q(
    `select w.*, s.impact_tier, count(*) over()::int as total
     from works w left join sources s on s.id = w.source_id ${w.sql}
     order by ${order}, w.id limit ${limit} offset ${offset}`,
    w.params,
  );
  return { total: r.rows[0]?.total || 0, works: r.rows.map(serialize) };
}

// Límite simple por IP para endpoints que gastan presupuesto.
function rateLimit(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip;
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Demasiadas solicitudes. Intenta en un minuto.' });
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  // El estado sincronizado del Repositorio puede pesar hasta 500 KB; el resto de la API, 100 KB.
  const jsonSmall = express.json({ limit: '100kb' });
  const jsonState = express.json({ limit: '600kb' });
  app.use((req, res, next) => (req.path === '/api/me/state' ? jsonState : jsonSmall)(req, res, next));

  // CORS: con "*" la API pública queda abierta pero sin cookies; con una lista de orígenes,
  // solo esos orígenes pueden llamar a la API con la sesión del usuario.
  const origins = config.corsOrigin.split(',').map((s) => s.trim()).filter(Boolean);
  app.use('/api', (req, res, next) => {
    const origin = req.get('origin');
    if (origins.includes('*')) {
      res.set('Access-Control-Allow-Origin', '*');
    } else if (origin && origins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.vary('Origin');
    }
    res.set('Access-Control-Allow-Headers', 'content-type, authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use('/api', authRouter());

  // Latido liviano para mantener despierto el servicio en Render Free. No toca la base de datos,
  // así Neon puede suspenderse y no se gastan sus horas de cómputo gratuitas.
  app.get('/api/ping', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
  });

  app.get('/api/health', wrap(async (req, res) => {
    const r = await q(`select max(publication_date) filter (where publication_date <= (now() at time zone 'utc')::date) as latest,
                              count(*)::int as total from works`);
    const last = await q('select run_date, finished_at, works, error from ingest_runs order by id desc limit 1');
    res.json({
      ok: true,
      source: 'OpenAlex',
      latestDate: r.rows[0].latest,
      totalWorks: r.rows[0].total,
      lastRun: last.rows[0] || null,
      analysis: analysisEnabled(),
      fulltextRequiresCC: config.fulltext.requireCC,
    });
  }));

  app.get('/api/feed', wrap(async (req, res) => {
    const date = DATE_RE.test(req.query.date || '') ? req.query.date : new Date().toISOString().slice(0, 10);
    const filters = { date, sources: list(req.query.sources), fields: list(req.query.fields), tier: req.query.tier };
    const limit = clampInt(req.query.limit, 30, 1, 100);
    const offset = clampInt(req.query.offset, 0, 0, 100000);
    const [page, facets, days] = await Promise.all([
      listWorks(filters, { limit, offset, sort: req.query.sort }),
      facetsFor(filters),
      q(`select d::date::text as date, (select count(*)::int from works where publication_date = d::date) as count
         from generate_series($1::date - 6, $1::date, interval '1 day') d order by d desc`, [date]),
    ]);
    res.json({ date, ...page, facets, days: days.rows });
  }));

  app.get('/api/search', rateLimit(60, 60_000), wrap(async (req, res) => {
    const query = String(req.query.q || '').trim().slice(0, 200);
    if (query.length < 2) return res.status(400).json({ error: 'Escribe al menos 2 caracteres.' });
    const filters = { query, sources: list(req.query.sources), fields: list(req.query.fields), tier: req.query.tier };
    const limit = clampInt(req.query.limit, 30, 1, 100);
    const offset = clampInt(req.query.offset, 0, 0, 100000);
    let page = await listWorks(filters, { limit, offset, sort: req.query.sort });
    let live = false;
    let liveError = null;
    const mode = req.query.live || 'auto';
    if (offset === 0 && (mode === '1' || (mode === 'auto' && page.total < 10))) {
      try {
        const found = await searchWorks(query, { perPage: 25 });
        await upsertWorks(found);
        live = true;
        refreshSources().catch(() => {});
        page = await listWorks(filters, { limit, offset, sort: req.query.sort });
      } catch (e) {
        liveError = e instanceof BudgetError ? e.message : 'La búsqueda en OpenAlex no respondió.';
      }
    }
    const facets = await facetsFor(filters);
    res.json({ query, ...page, facets, live, liveError });
  }));

  app.get('/api/calendar', wrap(async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : new Date().toISOString().slice(0, 7);
    const r = await q(
      `select publication_date::text as date, count(*)::int as count from works
       where publication_date >= ($1 || '-01')::date and publication_date < (($1 || '-01')::date + interval '1 month')
       group by publication_date`, [month]);
    res.json({ month, days: Object.fromEntries(r.rows.map((x) => [x.date, x.count])) });
  }));

  const getWork = async (id) => {
    if (!ID_RE.test(id)) return null;
    const r = await q('select w.*, s.impact_tier, s.two_yr_mean_citedness, s.h_index from works w left join sources s on s.id = w.source_id where w.id = upper($1)', [id]);
    return r.rows[0] || null;
  };

  app.get('/api/works/:id', wrap(async (req, res) => {
    const w = await getWork(req.params.id);
    if (!w) return res.status(404).json({ error: 'Paper no encontrado' });
    if (!w.abstract) w.abstract = await backfillAbstract(w);
    const [references, ft, an] = await Promise.all([
      resolveReferences(w.referenced_works, 40),
      q('select status from works_fulltext where work_id = $1', [w.id]),
      q('select 1 from works_analysis where work_id = $1', [w.id]),
    ]);
    res.json({
      work: { ...serialize(w), source_citedness: w.two_yr_mean_citedness, source_h_index: w.h_index },
      references,
      fulltextStatus: ft.rows[0]?.status || null,
      analysis: { enabled: analysisEnabled(), cached: !!an.rows[0] },
    });
  }));

  app.get('/api/works/:id/fulltext', rateLimit(30, 60_000), wrap(async (req, res) => {
    const w = await getWork(req.params.id);
    if (!w) return res.status(404).json({ error: 'Paper no encontrado' });
    const ft = await getFulltext(w);
    res.json({ status: ft.status, sections: ft.sections, figures: ft.figures, refs: ft.refs, license: w.license });
  }));

  app.post('/api/works/:id/analysis', rateLimit(10, 60_000), wrap(async (req, res) => {
    const w = await getWork(req.params.id);
    if (!w) return res.status(404).json({ error: 'Paper no encontrado' });
    let ft = null;
    try { ft = await getFulltext(w); } catch { ft = null; }
    const a = await getAnalysis(w, ft);
    res.json(a);
  }));

  app.get('/api/usage', wrap(async (req, res) => {
    const rows = await usageToday();
    const spent = rows.reduce((s, r) => s + r.usd, 0);
    res.json({ budgetUsd: config.openalex.dailyBudgetUsd, spentUsd: Number(spent.toFixed(4)), byKind: rows });
  }));

  app.post('/api/admin/ingest', wrap(async (req, res) => {
    const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: 'No autorizado' });
    const days = clampInt(req.body?.days, config.ingest.windowDays, 1, 30);
    ingestWindow({ days }).catch((e) => console.error('ingesta manual:', e));
    res.status(202).json({ started: true, days });
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));
  app.use(express.static(path.join(here, '..', 'public'), { extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'La solicitud es demasiado grande.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Error interno del servidor' : err.message });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await migrate();
  const app = createApp();
  const server = app.listen(config.port, () => console.log(`AllFirstDiscovery escuchando en http://localhost:${config.port}`));
  if (config.ingest.scheduler) startScheduler();
  const stop = async () => { server.close(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
