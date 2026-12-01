import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

// Devuelve las fechas como 'YYYY-MM-DD' en vez de objetos Date con zona horaria.
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
export const q = (text, params) => pool.query(text, params);

export async function migrate() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  await q('create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())');
  const done = new Set((await q('select name from schema_migrations')).rows.map((r) => r.name));
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await fs.readFile(path.join(dir, f), 'utf8');
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(sql);
      await c.query('insert into schema_migrations (name) values ($1)', [f]);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      throw e;
    } finally {
      c.release();
    }
  }
}

const UTC_DAY = "(now() at time zone 'utc')::date";

export async function recordUsage(kind, usd) {
  await q(
    `insert into api_usage (day, kind, calls, usd) values (${UTC_DAY}, $1, 1, $2)
     on conflict (day, kind) do update set calls = api_usage.calls + 1, usd = api_usage.usd + excluded.usd`,
    [kind, usd],
  );
}

export async function spentToday() {
  const r = await q(`select coalesce(sum(usd), 0)::float as usd from api_usage where day = ${UTC_DAY}`);
  return r.rows[0].usd;
}

export async function usageToday() {
  const r = await q(`select kind, calls, usd::float from api_usage where day = ${UTC_DAY} order by kind`);
  return r.rows;
}

const WORK_COLS = [
  'id', 'doi', 'title', 'abstract', 'publication_date', 'type', 'language', 'source_id', 'source_name',
  'authors', 'authors_text', 'topic', 'topic_field', 'topic_subfield', 'topic_domain', 'keywords', 'keywords_text',
  'cited_by_count', 'referenced_works', 'is_oa', 'oa_status', 'oa_url', 'pdf_url', 'landing_url', 'license',
  'has_grobid', 'grobid_url',
];

export async function upsertWorks(rows) {
  if (!rows.length) return 0;
  const values = [];
  const params = [];
  rows.forEach((w, i) => {
    const base = i * WORK_COLS.length;
    values.push(`(${WORK_COLS.map((_, j) => `$${base + j + 1}`).join(',')})`);
    for (const c of WORK_COLS) params.push(c === 'authors' ? JSON.stringify(w[c] || []) : w[c] ?? null);
  });
  const updates = WORK_COLS.filter((c) => c !== 'id')
    // No borrar un abstract recuperado de Crossref si OpenAlex sigue sin traerlo.
    .map((c) => (c === 'abstract' ? 'abstract = coalesce(excluded.abstract, works.abstract)' : `${c} = excluded.${c}`))
    .join(', ');
  await q(
    `insert into works (${WORK_COLS.join(',')}) values ${values.join(',')}
     on conflict (id) do update set ${updates}, updated_at = now()`,
    params,
  );
  return rows.length;
}

export async function upsertSources(rows) {
  for (const s of rows) {
    await q(
      `insert into sources (id, name, issn_l, type, publisher, is_oa, is_in_doaj, two_yr_mean_citedness, h_index, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       on conflict (id) do update set name=excluded.name, issn_l=excluded.issn_l, type=excluded.type, publisher=excluded.publisher,
         is_oa=excluded.is_oa, is_in_doaj=excluded.is_in_doaj, two_yr_mean_citedness=excluded.two_yr_mean_citedness,
         h_index=excluded.h_index, updated_at=now()`,
      [s.id, s.name, s.issn_l, s.type, s.publisher, s.is_oa, s.is_in_doaj, s.two_yr_mean_citedness, s.h_index],
    );
  }
}

// Nivel de impacto ESTIMADO: percentil del promedio de citas a 2 años (OpenAlex) entre las revistas de la base.
// No equivale a los cuartiles oficiales de JCR o SJR.
export async function computeImpactTiers() {
  await q(`
    with ranked as (
      select id, percent_rank() over (order by two_yr_mean_citedness) as pr
      from sources where type = 'journal' and two_yr_mean_citedness is not null
    )
    update sources s set impact_percentile = r.pr,
      impact_tier = case when r.pr >= 0.99 then 'Top 1%' when r.pr >= 0.75 then 'Q1'
                         when r.pr >= 0.50 then 'Q2' when r.pr >= 0.25 then 'Q3' else 'Q4' end
    from ranked r where s.id = r.id`);
}

export async function startRun(date) {
  const r = await q('insert into ingest_runs (run_date) values ($1) returning id', [date]);
  return r.rows[0].id;
}

export async function finishRun(id, { works = 0, pages = 0, error = null }) {
  await q('update ingest_runs set finished_at = now(), works = $2, pages = $3, error = $4 where id = $1', [id, works, pages, error]);
}
