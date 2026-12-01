import test from 'node:test';
import assert from 'node:assert/strict';
import { reconstructAbstract, mapWork, shortId } from '../src/openalex.js';
import { parseTei, classifyHeading, isCC } from '../src/fulltext.js';
import { parseAnalysis } from '../src/analysis.js';
import { lastDays } from '../src/ingest.js';
import { TEI } from './fake-apis.js';

test('reconstruye el abstract desde el índice invertido', () => {
  assert.equal(reconstructAbstract({ found: [2], We: [0], acceleration: [3], measured: [1] }), 'We measured found acceleration');
  assert.equal(reconstructAbstract(null), null);
});

test('mapea un work de OpenAlex al formato interno', () => {
  const w = mapWork({
    id: 'https://openalex.org/W42', doi: 'https://doi.org/10.1/XYZ', title: 'A <i>b</i> c', publication_date: '2026-11-26', type: 'article',
    primary_location: { landing_page_url: 'https://x', source: { id: 'https://openalex.org/S9', display_name: 'J' } },
    best_oa_location: { license: 'cc-by', pdf_url: 'https://x.pdf' }, open_access: { is_oa: true, oa_status: 'gold' },
    authorships: [{ author: { display_name: 'Ana' }, institutions: [{ display_name: 'U' }] }],
    primary_topic: { display_name: 'T', field: { display_name: 'F' } }, keywords: [{ display_name: 'k' }],
    referenced_works: ['https://openalex.org/W1'], has_content: { grobid_xml: true }, content_urls: { grobid_xml: 'https://c' },
  });
  assert.equal(w.id, 'W42');
  assert.equal(w.doi, '10.1/XYZ');
  assert.equal(w.title, 'A b c');
  assert.equal(w.source_id, 'S9');
  assert.deepEqual(w.referenced_works, ['W1']);
  assert.equal(w.license, 'cc-by');
  assert.equal(w.has_grobid, true);
  assert.equal(w.authors[0].institutions[0], 'U');
  assert.equal(shortId('https://openalex.org/S1'), 'S1');
});

test('clasifica encabezados según la anatomía del paper', () => {
  assert.equal(classifyHeading('1. Introduction'), 'intro');
  assert.equal(classifyHeading('Materials and Methods'), 'meth');
  assert.equal(classifyHeading('Results'), 'res');
  assert.equal(classifyHeading('Discussion and conclusions'), 'disc');
  assert.equal(classifyHeading('2.1 Study area'), null);
});

test('convierte TEI de GROBID en secciones, figuras y referencias', () => {
  const t = parseTei(TEI);
  assert.equal(t.abstract, 'Rock glaciers are accelerating.');
  assert.deepEqual(t.sections.map((s) => s.kind), ['intro', 'meth', 'meth', 'res', 'disc']);
  assert.equal(t.sections[0].paragraphs.length, 2);
  assert.equal(t.figures[0].caption, 'Velocity time series of 300 rock glaciers.');
  assert.equal(t.refs[0].title, 'Permafrost warming in the Andes');
  assert.equal(t.refs[0].year, '2019');
  assert.equal(t.refs[0].doi, '10.1/abc');
});

test('reconoce licencias Creative Commons', () => {
  assert.ok(isCC('cc-by'));
  assert.ok(isCC('cc-by-nc-nd'));
  assert.ok(!isCC(null));
  assert.ok(!isCC('publisher-specific-oa'));
});

test('extrae y limpia el JSON del análisis', () => {
  const a = parseAnalysis('Aquí va: {"abs":{"puntos":[{"etiqueta":"Hallazgo","texto":"X"}]},"res":{"puntos":[{"texto":5}]}} fin');
  assert.equal(a.abs[0].texto, 'X');
  assert.deepEqual(a.res, []);
  assert.deepEqual(a.meth, []);
});

test('calcula la ventana de días', () => {
  assert.deepEqual(lastDays(3, new Date('2026-11-27T10:00:00Z')), ['2026-11-27', '2026-11-26', '2026-11-25']);
});
