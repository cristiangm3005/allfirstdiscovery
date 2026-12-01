import * as cheerio from 'cheerio';
import { config } from './config.js';
import { q } from './db.js';
import { oaGet, fetchByIds, shortId } from './openalex.js';

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

/** Clasifica un encabezado en la anatomía clásica del paper. */
export function classifyHeading(h) {
  const t = (h || '').toLowerCase();
  if (/introduc|background|antecedent|motivation|related work|state of the art/.test(t)) return 'intro';
  if (/method|material|experimental|procedure|study design|participants|data collection|dataset|setup|metodolog|protocol/.test(t)) return 'meth';
  if (/result|finding|resultado|evaluation|experiments?$/.test(t)) return 'res';
  if (/discussion|conclusion|implication|limitation|outlook|future work|discusi|summary/.test(t)) return 'disc';
  return null;
}

/** Convierte el TEI XML de GROBID en secciones, figuras y referencias. */
export function parseTei(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const abstract = clean($('teiHeader profileDesc abstract').text()) || null;
  const sections = [];
  let current = null;
  $('text > body > div').each((i, div) => {
    const heading = clean($(div).children('head').first().text());
    const paragraphs = $(div).children('p').map((_, p) => clean($(p).text())).get().filter((p) => p.length > 1);
    if (!paragraphs.length && !heading) return;
    const kind = classifyHeading(heading) || current || (sections.length === 0 ? 'intro' : null) || 'res';
    current = kind;
    sections.push({ heading, kind, paragraphs });
  });
  const figures = $('text figure').map((_, f) => ({
    label: clean($(f).children('head').first().text()) || clean($(f).children('label').first().text()),
    caption: clean($(f).children('figDesc').first().text()),
    table: $(f).attr('type') === 'table',
  })).get().filter((f) => f.caption);
  const refs = $('text back listBibl biblStruct').map((_, b) => {
    const analytic = clean($(b).find('analytic > title').first().text());
    const monogr = clean($(b).find('monogr > title').first().text());
    return {
      title: analytic || monogr,
      venue: analytic ? monogr : null,
      authors: $(b).find('author persName surname').map((__, s) => clean($(s).text())).get().slice(0, 3),
      year: ($(b).find('imprint date').attr('when') || '').slice(0, 4) || null,
      doi: clean($(b).find('idno[type="DOI"]').first().text()) || null,
    };
  }).get().filter((r) => r.title);
  return { abstract, sections, figures, refs };
}

export const isCC = (license) => !!license && /^cc|public-domain|^pd/i.test(license);

/** Texto completo bajo demanda (costo 0,01 USD por documento en OpenAlex), con caché permanente. */
export async function getFulltext(work) {
  const cached = await q('select * from works_fulltext where work_id = $1', [work.id]);
  if (cached.rows[0]) return cached.rows[0];
  if (!work.has_grobid || !work.grobid_url) return { status: 'unavailable', sections: [], figures: [], refs: [] };
  if (config.fulltext.requireCC && !isCC(work.license)) return { status: 'restricted', sections: [], figures: [], refs: [] };
  let row;
  try {
    const xml = await oaGet(work.grobid_url, {}, 'content');
    const parsed = parseTei(xml);
    row = { status: parsed.sections.length ? 'ok' : 'unavailable', ...parsed };
  } catch (e) {
    if (e.name === 'BudgetError') throw e;
    row = { status: 'error', sections: [], figures: [], refs: [], abstract: null };
  }
  await q(
    `insert into works_fulltext (work_id, status, sections, figures, refs, abstract) values ($1,$2,$3,$4,$5,$6)
     on conflict (work_id) do update set status=excluded.status, sections=excluded.sections, figures=excluded.figures,
       refs=excluded.refs, abstract=excluded.abstract, fetched_at=now()`,
    [work.id, row.status, JSON.stringify(row.sections), JSON.stringify(row.figures), JSON.stringify(row.refs), row.abstract || null],
  );
  if (!work.abstract && row.abstract) await q('update works set abstract = $2 where id = $1', [work.id, row.abstract]);
  return row;
}

/** Si OpenAlex no trae abstract, intenta con Crossref (JATS) usando el DOI. */
export async function backfillAbstract(work) {
  if (work.abstract || !work.doi) return work.abstract;
  try {
    const url = new URL(`works/${work.doi.split('/').map(encodeURIComponent).join('/')}`, config.crossref.base.replace(/\/?$/, '/'));
    if (config.crossref.mailto) url.searchParams.set('mailto', config.crossref.mailto);
    const res = await fetch(url, { headers: { 'User-Agent': `AllFirstDiscovery/1.0 (mailto:${config.crossref.mailto || 'sin-correo'})` } });
    if (!res.ok) return null;
    const data = await res.json();
    const jats = data?.message?.abstract;
    if (!jats) return null;
    const text = clean(jats.replace(/<jats:title>[^<]*<\/jats:title>/gi, ' ').replace(/<[^>]+>/g, ' '));
    if (text) await q('update works set abstract = $2 where id = $1', [work.id, text]);
    return text || null;
  } catch {
    return null;
  }
}

/** Resuelve los primeros N trabajos citados: primero en la base, luego en OpenAlex (1 llamada por cada 50). */
export async function resolveReferences(ids, limit = 40) {
  const want = (ids || []).slice(0, limit);
  if (!want.length) return [];
  const found = new Map();
  const local = await q(
    `select id, title, extract(year from publication_date)::int as year, source_name as venue,
            authors->0->>'name' as first_author, doi from works where id = any($1)`, [want]);
  local.rows.forEach((r) => found.set(r.id, r));
  const cached = await q('select * from ref_cache where id = any($1)', [want.filter((i) => !found.has(i))]);
  cached.rows.forEach((r) => found.set(r.id, r));
  const missing = want.filter((i) => !found.has(i));
  if (missing.length) {
    try {
      const res = await fetchByIds('works', missing, 'id,title,display_name,publication_year,primary_location,authorships,doi');
      for (const w of res) {
        const r = {
          id: shortId(w.id),
          title: (w.title || w.display_name || '').replace(/<[^>]+>/g, ''),
          year: w.publication_year || null,
          venue: w.primary_location?.source?.display_name || null,
          first_author: w.authorships?.[0]?.author?.display_name || null,
          doi: w.doi ? String(w.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') : null,
        };
        found.set(r.id, r);
        await q(`insert into ref_cache (id, title, year, venue, first_author, doi) values ($1,$2,$3,$4,$5,$6)
                 on conflict (id) do nothing`, [r.id, r.title, r.year, r.venue, r.first_author, r.doi]);
      }
    } catch (e) {
      if (e.name !== 'BudgetError') console.warn('referencias:', e.message);
    }
  }
  return want.map((i) => found.get(i)).filter(Boolean);
}
