import { config } from './config.js';
import { q } from './db.js';

export const analysisEnabled = () => !!config.analysis.anthropicKey;

const KEYS = ['title', 'abs', 'intro', 'res', 'disc', 'meth', 'ref'];

export function buildPrompt(work, ft) {
  const parts = [`TÍTULO: ${work.title}`, `REVISTA: ${work.source_name || 's/d'} (${work.publication_date})`];
  if (work.abstract) parts.push(`ABSTRACT:\n${work.abstract}`);
  let budget = 60000;
  for (const s of ft?.sections || []) {
    const block = `SECCIÓN [${s.kind}] ${s.heading || ''}\n${s.paragraphs.join('\n')}`;
    if (block.length > budget) { parts.push(block.slice(0, budget)); break; }
    parts.push(block);
    budget -= block.length;
  }
  if (ft?.figures?.length) parts.push('FIGURAS:\n' + ft.figures.map((f) => `${f.label}: ${f.caption}`).join('\n'));
  return `Eres un analista científico. Analiza SOLO el texto entregado del paper; no agregues datos externos.
Si una sección no está en el texto, dilo explícitamente ("No disponible en el texto entregado").
Responde en español y devuelve EXCLUSIVAMENTE un JSON con estas claves, cada una con un objeto {"puntos": [{"etiqueta": string, "texto": string}]}:
- "title": qué propone exactamente el paper y quién lo respalda
- "abs": síntesis ejecutiva y hallazgo central
- "intro": qué se sabe, qué brecha aborda, hipótesis
- "res": resultados principales e interpretación de cada figura o tabla mencionada
- "disc": interpretación frente a trabajos previos, implicaciones, nuevas hipótesis
- "meth": protocolo paso a paso con el detalle necesario para reproducirlo
- "ref": qué tipo de trabajos citados sostienen la temática y la metodología

${parts.join('\n\n')}`;
}

export function parseAnalysis(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('La respuesta del modelo no contenía JSON');
  const obj = JSON.parse(text.slice(start, end + 1));
  const out = {};
  for (const k of KEYS) {
    const puntos = Array.isArray(obj?.[k]?.puntos) ? obj[k].puntos : [];
    out[k] = puntos
      .filter((p) => p && typeof p.texto === 'string')
      .map((p) => ({ etiqueta: String(p.etiqueta || '').slice(0, 80), texto: String(p.texto).slice(0, 2000) }));
  }
  return out;
}

export async function getAnalysis(work, ft, { force = false } = {}) {
  if (!force) {
    const c = await q('select content, model, created_at from works_analysis where work_id = $1', [work.id]);
    if (c.rows[0]) return { ...c.rows[0], cached: true };
  }
  if (!analysisEnabled()) {
    const e = new Error('El análisis con IA no está configurado (falta ANTHROPIC_API_KEY).');
    e.status = 501;
    throw e;
  }
  const res = await fetch(new URL('/v1/messages', config.analysis.base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.analysis.anthropicKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: config.analysis.model,
      max_tokens: 4000,
      messages: [{ role: 'user', content: buildPrompt(work, ft) }],
    }),
  });
  if (!res.ok) {
    const e = new Error(`Error del servicio de análisis (${res.status})`);
    e.status = 502;
    throw e;
  }
  const data = await res.json();
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const content = parseAnalysis(text);
  await q(
    `insert into works_analysis (work_id, model, content) values ($1,$2,$3)
     on conflict (work_id) do update set model=excluded.model, content=excluded.content, created_at=now()`,
    [work.id, config.analysis.model, JSON.stringify(content)],
  );
  return { content, model: config.analysis.model, created_at: new Date().toISOString(), cached: false };
}
