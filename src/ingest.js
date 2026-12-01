import { config } from './config.js';
import { q, upsertWorks, upsertSources, computeImpactTiers, startRun, finishRun } from './db.js';
import { oaGet, mapWork, mapSource, fetchByIds, WORK_SELECT, BudgetError } from './openalex.js';

const SOURCE_SELECT = 'id,display_name,issn_l,type,host_organization_name,is_oa,is_in_doaj,summary_stats';
const ingestOpts = () => ({ maxShare: config.openalex.ingestShare });

export function isoDay(d) {
  return new Date(d).toISOString().slice(0, 10);
}

export function lastDays(n, today = new Date()) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    out.push(isoDay(d));
  }
  return out;
}

/** Revistas ya evaluadas cuyo nivel de impacto no se conserva (plan gratuito). */
export async function excludedSources() {
  const keep = config.ingest.keepTiers;
  if (!keep.length) return null;
  const r = await q(
    `select id from sources where impact_tier is not null and not (impact_tier = any($1::text[]))`,
    [keep],
  );
  return new Set(r.rows.map((x) => x.id));
}

/** Descarga (con cursor) todos los artículos con fecha de publicación = date y los guarda. */
export async function ingestDate(date, { log = console.log, exclude } = {}) {
  if (exclude === undefined) exclude = await excludedSources();
  const runId = await startRun(date);
  const filter = `from_publication_date:${date},to_publication_date:${date},type:${config.ingest.types.join('|')}`;
  let cursor = '*';
  let works = 0;
  let pages = 0;
  try {
    while (cursor) {
      const data = await oaGet('/works', { filter, select: WORK_SELECT, per_page: 100, cursor }, 'list', ingestOpts());
      const results = data.results || [];
      const rows = results.map(mapWork).filter((w) => w.id && w.title && w.publication_date)
        // Con filtro de impacto: se omiten los papers sin revista y los de revistas ya descartadas.
        .filter((w) => !exclude || (w.source_id && !exclude.has(w.source_id)));
      await upsertWorks(rows);
      works += rows.length;
      pages += 1;
      cursor = results.length ? data.meta?.next_cursor : null;
      if (pages % 20 === 0) log(`  ${date}: ${works} papers…`);
    }
    await finishRun(runId, { works, pages });
  } catch (e) {
    await finishRun(runId, { works, pages, error: e.message });
    throw e;
  }
  return { date, works, pages };
}

/** Trae (o refresca cada 30 días) las revistas de los papers guardados y recalcula el impacto estimado. */
export async function refreshSources() {
  const r = await q(`
    select distinct w.source_id from works w
    left join sources s on s.id = w.source_id
    where w.source_id is not null and (s.id is null or s.updated_at < now() - interval '30 days')
    limit 5000`);
  const ids = r.rows.map((x) => x.source_id);
  if (ids.length) {
    const sources = await fetchByIds('sources', ids, SOURCE_SELECT, ingestOpts());
    await upsertSources(sources.map(mapSource).filter((s) => s.id && s.name));
  }
  await computeImpactTiers();
  return ids.length;
}

/** Ingesta nocturna: re-ingesta los últimos N días (los registros nuevos llegan con días de retraso). */
export async function ingestWindow({ days = config.ingest.windowDays, today = new Date(), log = console.log } = {}) {
  const summary = [];
  const exclude = await excludedSources();
  for (const date of lastDays(days, today)) {
    try {
      const res = await ingestDate(date, { log, exclude });
      log(`✓ ${date}: ${res.works} papers en ${res.pages} páginas`);
      summary.push(res);
    } catch (e) {
      log(`✗ ${date}: ${e.message}`);
      summary.push({ date, error: e.message });
      if (e instanceof BudgetError) break;
    }
  }
  try {
    const n = await refreshSources();
    log(`✓ revistas actualizadas: ${n}`);
  } catch (e) {
    log(`✗ revistas: ${e.message}`);
  }
  return summary;
}
