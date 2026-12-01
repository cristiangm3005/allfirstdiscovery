import cron from 'node-cron';
import { config } from './config.js';
import { ingestWindow } from './ingest.js';
import { prune } from './prune.js';

let running = false;

export async function runIngest(reason = 'programada') {
  if (running) return console.log('Ingesta ya en curso; se omite.');
  running = true;
  console.log(`Ingesta ${reason}: últimos ${config.ingest.windowDays} días`);
  try {
    await ingestWindow();
    await prune();
  } catch (e) {
    console.error('Ingesta falló:', e.message);
  } finally {
    running = false;
  }
}

export function startScheduler() {
  if (!config.openalex.key) console.warn('⚠ Falta OPENALEX_API_KEY: OpenAlex la exige desde febrero de 2026.');
  cron.schedule(config.ingest.cron, () => runIngest(), { timezone: 'UTC' });
  console.log(`Ingesta programada: "${config.ingest.cron}" (UTC)`);
  if (config.ingest.onStart) runIngest('al iniciar');
}
