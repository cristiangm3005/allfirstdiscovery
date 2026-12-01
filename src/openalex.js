import { config } from './config.js';
import { recordUsage, spentToday } from './db.js';

// Costos oficiales por llamada (USD), https://help.openalex.org/api/authentication/
export const COST = { singleton: 0, list: 0.0001, search: 0.001, content: 0.01 };

export class BudgetError extends Error {
  constructor(msg) { super(msg); this.name = 'BudgetError'; this.status = 429; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let chain = Promise.resolve();
let last = 0;
// Limitador global: espacia todas las llamadas según OPENALEX_MAX_RPS.
function throttle() {
  const gap = 1000 / config.openalex.maxRps;
  chain = chain.then(async () => {
    const wait = last + gap - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
  });
  return chain;
}

/**
 * Llama a OpenAlex con reintentos, control de presupuesto y registro de uso.
 * @param {string} pathOrUrl  ruta relativa (/works) o URL absoluta (content.openalex.org)
 * @param {object} params     parámetros de query
 * @param {'singleton'|'list'|'search'|'content'} kind
 * @param {{maxShare?: number}} opts  fracción máxima del presupuesto diario que puede usar quien llama
 */
export async function oaGet(pathOrUrl, params = {}, kind = 'list', { maxShare = 1 } = {}) {
  const cost = COST[kind] ?? COST.list;
  if (cost > 0) {
    const spent = await spentToday();
    if (spent + cost > config.openalex.dailyBudgetUsd * maxShare) {
      throw new BudgetError('Se alcanzó el presupuesto diario de OpenAlex. Se reanuda a medianoche UTC.');
    }
  }
  const url = new URL(pathOrUrl, config.openalex.base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  if (config.openalex.key) url.searchParams.set('api_key', config.openalex.key);

  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    await throttle();
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': 'AllFirstDiscovery/1.0', Accept: kind === 'content' ? '*/*' : 'application/json' } });
    } catch (e) {
      lastErr = e;
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      if (body.reason === 'daily_budget') throw new BudgetError('OpenAlex informa que el presupuesto diario de la clave se agotó.');
      const retry = Number(res.headers.get('retry-after')) || 2 ** attempt;
      await sleep(retry * 1000);
      continue;
    }
    if (res.status >= 500) { lastErr = new Error(`OpenAlex ${res.status}`); await sleep(1000 * 2 ** attempt); continue; }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`OpenAlex ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    if (cost > 0) await recordUsage(kind, cost);
    return kind === 'content' ? res.text() : res.json();
  }
  throw lastErr || new Error('OpenAlex no respondió después de varios intentos');
}

export const shortId = (id) => (id ? String(id).replace(/^https?:\/\/openalex\.org\//i, '') : null);
const stripTags = (s) => (s ? String(s).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : s);

/** OpenAlex entrega el abstract como índice invertido {palabra: [posiciones]}. */
export function reconstructAbstract(inv) {
  if (!inv || typeof inv !== 'object') return null;
  const words = [];
  for (const [word, positions] of Object.entries(inv)) for (const p of positions) words[p] = word;
  const text = words.filter((w) => w !== undefined).join(' ').replace(/\s+/g, ' ').trim();
  return text || null;
}

export const WORK_SELECT = [
  'id', 'doi', 'title', 'display_name', 'publication_date', 'type', 'language', 'primary_location', 'best_oa_location',
  'open_access', 'authorships', 'primary_topic', 'keywords', 'cited_by_count', 'referenced_works',
  'abstract_inverted_index', 'has_content', 'content_urls',
].join(',');

export function mapWork(w) {
  const loc = w.primary_location || {};
  const src = loc.source || {};
  const best = w.best_oa_location || {};
  const authors = (w.authorships || []).map((a) => ({
    name: stripTags(a.author?.display_name || a.raw_author_name || ''),
    orcid: a.author?.orcid || null,
    position: a.author_position || null,
    institutions: (a.institutions || []).map((i) => i.display_name).filter(Boolean),
    corresponding: !!a.is_corresponding,
  })).filter((a) => a.name);
  const keywords = (w.keywords || []).map((k) => k.display_name || k.keyword).filter(Boolean).slice(0, 8);
  const topic = w.primary_topic || null;
  return {
    id: shortId(w.id),
    doi: w.doi ? String(w.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, '') : null,
    title: stripTags(w.title || w.display_name || ''),
    abstract: reconstructAbstract(w.abstract_inverted_index),
    publication_date: w.publication_date,
    type: w.type || null,
    language: w.language || null,
    source_id: shortId(src.id),
    source_name: src.display_name || null,
    authors,
    authors_text: authors.map((a) => a.name).join(' '),
    topic: topic?.display_name || null,
    topic_field: topic?.field?.display_name || null,
    topic_subfield: topic?.subfield?.display_name || null,
    topic_domain: topic?.domain?.display_name || null,
    keywords,
    keywords_text: keywords.join(' '),
    cited_by_count: w.cited_by_count || 0,
    referenced_works: (w.referenced_works || []).map(shortId),
    is_oa: !!w.open_access?.is_oa,
    oa_status: w.open_access?.oa_status || null,
    oa_url: w.open_access?.oa_url || null,
    pdf_url: best.pdf_url || loc.pdf_url || null,
    landing_url: loc.landing_page_url || best.landing_page_url || (w.doi || null),
    license: best.license || loc.license || null,
    has_grobid: !!w.has_content?.grobid_xml,
    grobid_url: w.content_urls?.grobid_xml || null,
  };
}

export function mapSource(s) {
  return {
    id: shortId(s.id),
    name: s.display_name,
    issn_l: s.issn_l || null,
    type: s.type || null,
    publisher: s.host_organization_name || null,
    is_oa: s.is_oa ?? null,
    is_in_doaj: s.is_in_doaj ?? null,
    two_yr_mean_citedness: s.summary_stats?.['2yr_mean_citedness'] ?? null,
    h_index: s.summary_stats?.h_index ?? null,
  };
}

/** Busca hasta 50 entidades por ID en una sola llamada (filtro openalex:A|B|C). */
export async function fetchByIds(entity, ids, select, opts) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const data = await oaGet(`/${entity}`, { filter: `openalex:${chunk.join('|')}`, select, per_page: 50 }, 'list', opts);
    out.push(...(data.results || []));
  }
  return out;
}

export async function searchWorks(query, { perPage = 25 } = {}) {
  const data = await oaGet('/works', {
    search: query,
    filter: `type:${config.ingest.types.join('|')}`,
    select: WORK_SELECT,
    per_page: perPage,
  }, 'search');
  return (data.results || []).map(mapWork).filter((w) => w.title && w.publication_date);
}
