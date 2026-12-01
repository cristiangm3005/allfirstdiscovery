import { config } from './config.js';
import { q } from './db.js';

// Papers que nunca se borran: alguien ya pidió su texto completo o su análisis.
const PROTECTED = `w.id not in (select work_id from works_fulltext) and w.id not in (select work_id from works_analysis)`;

export async function dbSizeMb() {
  const r = await q('select pg_database_size(current_database())::float / 1048576 as mb');
  return r.rows[0].mb;
}

/**
 * Mantiene la base dentro del plan gratuito:
 * 1. Borra papers de revistas cuyo nivel de impacto no se conserva (INGEST_KEEP_TIERS).
 * 2. Borra papers con fecha de publicación anterior a RETENTION_DAYS.
 * 3. Si la base supera MAX_DB_MB, borra el día más antiguo (uno por ejecución).
 */
export async function prune({ log = console.log } = {}) {
  const out = { tier: 0, old: 0, size: 0 };
  const keep = config.ingest.keepTiers;
  if (keep.length) {
    const r = await q(
      `delete from works w where ${PROTECTED} and not exists (
         select 1 from sources s where s.id = w.source_id and s.impact_tier = any($1::text[]))`,
      [keep],
    );
    out.tier = r.rowCount;
  }
  if (config.retention.days > 0) {
    const r = await q(
      `delete from works w where ${PROTECTED} and w.publication_date < current_date - $1::int`,
      [config.retention.days],
    );
    out.old = r.rowCount;
  }
  if (config.retention.maxDbMb > 0 && (await dbSizeMb()) > config.retention.maxDbMb) {
    const r = await q(
      `delete from works w where ${PROTECTED} and w.publication_date = (
         select min(publication_date) from works)`,
    );
    out.size = r.rowCount;
  }
  await q(`delete from ref_cache where fetched_at < now() - interval '60 days'`);
  if (out.tier || out.old || out.size) await q('vacuum (analyze) works');
  log(`✓ limpieza: ${out.tier} fuera del filtro de impacto, ${out.old} antiguos, ${out.size} por tamaño · base ${(await dbSizeMb()).toFixed(0)} MB`);
  return out;
}
