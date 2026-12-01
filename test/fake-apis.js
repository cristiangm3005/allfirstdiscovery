// Servidor falso con el formato de respuesta documentado de OpenAlex y Crossref (2026).
import http from 'node:http';

const inv = (text) => {
  const o = {};
  text.split(' ').forEach((w, i) => { (o[w] ||= []).push(i); });
  return o;
};

const work = (n, extra = {}) => ({
  id: `https://openalex.org/W100${n}`,
  doi: `https://doi.org/10.1234/test.${n}`,
  title: `Rock <i>glacier</i> dynamics study ${n}`,
  display_name: `Rock glacier dynamics study ${n}`,
  publication_date: '2026-11-26',
  type: 'article',
  language: 'en',
  primary_location: {
    is_oa: true,
    landing_page_url: `https://example.org/article/${n}`,
    pdf_url: null,
    license: 'cc-by',
    source: { id: n % 2 ? 'https://openalex.org/S11' : 'https://openalex.org/S22', display_name: n % 2 ? 'Journal of Glaciology' : 'Small Regional Journal', type: 'journal' },
  },
  best_oa_location: { is_oa: true, landing_page_url: `https://example.org/article/${n}`, pdf_url: `https://example.org/article/${n}.pdf`, license: 'cc-by' },
  open_access: { is_oa: true, oa_status: 'gold', oa_url: `https://example.org/article/${n}.pdf`, any_repository_has_fulltext: true },
  authorships: [
    { author_position: 'first', author: { id: 'https://openalex.org/A1', display_name: 'Ana Pérez', orcid: null }, institutions: [{ id: 'https://openalex.org/I1', display_name: 'Universidad de Atacama' }], is_corresponding: true, raw_author_name: 'Ana Pérez' },
    { author_position: 'last', author: { id: 'https://openalex.org/A2', display_name: 'John Smith', orcid: null }, institutions: [], is_corresponding: false, raw_author_name: 'J. Smith' },
  ],
  primary_topic: { id: 'https://openalex.org/T1', display_name: 'Cryosphere and Permafrost', subfield: { display_name: 'Earth-Surface Processes' }, field: { display_name: 'Earth and Planetary Sciences' }, domain: { display_name: 'Physical Sciences' } },
  keywords: [{ id: 'k1', display_name: 'permafrost', score: 0.6 }],
  cited_by_count: 10 * n,
  referenced_works: ['https://openalex.org/W9001', 'https://openalex.org/W9002'],
  abstract_inverted_index: n === 5 ? null : inv(`We measured rock glacier velocity number ${n} and found acceleration`),
  has_content: { pdf: true, grobid_xml: n === 1 },
  content_urls: n === 1 ? { pdf: null, grobid_xml: 'CONTENT/works/W1001.grobid-xml' } : null,
  ...extra,
});

export const TEI = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0"><teiHeader><fileDesc><titleStmt><title>Rock glacier dynamics study 1</title></titleStmt></fileDesc>
<profileDesc><abstract><div><p>Rock glaciers are accelerating.</p></div></abstract></profileDesc></teiHeader>
<text><body>
<div><head>1. Introduction</head><p>Rock glaciers store water in arid mountains.</p><p>Their response to warming is unknown.</p></div>
<div><head>2. Materials and methods</head><p>We used InSAR time series between 2016 and 2023.</p></div>
<div><head>2.1 Study area</head><p>The study area covers the semi-arid Andes.</p></div>
<div><head>3. Results</head><p>Mean velocity increased by 45 percent.</p>
<figure xml:id="fig_0"><head>Figure 1</head><figDesc>Velocity time series of 300 rock glaciers.</figDesc></figure></div>
<div><head>4. Discussion</head><p>Warming permafrost explains the acceleration.</p></div>
</body><back><div type="references"><listBibl>
<biblStruct><analytic><title level="a">Permafrost warming in the Andes</title><author><persName><surname>Rojas</surname></persName></author><idno type="DOI">10.1/abc</idno></analytic><monogr><title level="j">Permafrost Journal</title><imprint><date when="2019"/></imprint></monogr></biblStruct>
</listBibl></div></back></text></TEI>`;

export function startFake() {
  const calls = [];
  let fail429 = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push(url.pathname + url.search);
    const send = (obj, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    if (fail429 > 0) { fail429--; return send({ error: 'too many', reason: 'requests_per_second' }, 429, { 'retry-after': '0' }); }
    const filter = url.searchParams.get('filter') || '';
    if (url.pathname === '/works' && filter.startsWith('openalex:')) {
      const ids = filter.slice(9).split('|');
      return send({ meta: {}, results: ids.map((id) => ({ id: `https://openalex.org/${id}`, title: `Referenced paper ${id}`, publication_year: 2018, primary_location: { source: { display_name: 'Nature' } }, authorships: [{ author: { display_name: 'Rojas' } }], doi: null })) });
    }
    if (url.pathname === '/works' && url.searchParams.get('search')) {
      return send({ meta: { count: 1 }, results: [work(7, { publication_date: '2024-03-01', title: 'Andean water towers under climate change' })] });
    }
    if (url.pathname === '/works') {
      const cursor = url.searchParams.get('cursor');
      if (cursor === '*') return send({ meta: { count: 5, next_cursor: 'c2' }, results: [work(1), work(2), work(3)] });
      if (cursor === 'c2') return send({ meta: { count: 5, next_cursor: 'c3' }, results: [work(4), work(5)] });
      return send({ meta: { count: 5, next_cursor: null }, results: [] });
    }
    if (url.pathname === '/sources') {
      return send({ meta: {}, results: [
        { id: 'https://openalex.org/S11', display_name: 'Journal of Glaciology', issn_l: '0022-1430', type: 'journal', host_organization_name: 'CUP', is_oa: true, is_in_doaj: true, summary_stats: { '2yr_mean_citedness': 9.5, h_index: 120, i10_index: 1 } },
        { id: 'https://openalex.org/S22', display_name: 'Small Regional Journal', issn_l: null, type: 'journal', host_organization_name: null, is_oa: false, is_in_doaj: false, summary_stats: { '2yr_mean_citedness': 0.4, h_index: 3, i10_index: 0 } },
      ] });
    }
    if (url.pathname.startsWith('/CONTENT/')) {
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(TEI);
    }
    if (url.pathname.startsWith('/crossref/works/')) {
      return send({ message: { abstract: '<jats:title>Abstract</jats:title><jats:p>Crossref abstract for paper five.</jats:p>' } });
    }
    send({ error: 'not found' }, 404);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      base: `http://127.0.0.1:${port}`,
      calls,
      failNext: (n) => { fail429 = n; },
      close: () => new Promise((r) => server.close(r)),
    });
  }));
}
