import { migrate, pool, usageToday } from './db.js';
import { ingestDate, ingestWindow, refreshSources } from './ingest.js';
import { prune } from './prune.js';

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

try {
  await migrate();
  if (cmd === 'migrate') {
    console.log('Base de datos lista.');
  } else if (cmd === 'ingest') {
    const date = arg('date');
    if (date) {
      const r = await ingestDate(date);
      console.log(`✓ ${r.date}: ${r.works} papers`);
      await refreshSources();
    } else {
      await ingestWindow({ days: Number(arg('days')) || undefined });
    }
    await prune();
  } else if (cmd === 'prune') {
    await prune();
  } else if (cmd === 'sources') {
    console.log(`Revistas actualizadas: ${await refreshSources()}`);
  } else if (cmd === 'usage') {
    console.table(await usageToday());
  } else {
    console.log(`Uso:
  npm run migrate
  npm run ingest -- --date 2026-11-26     (un día)
  npm run ingest -- --days 7              (últimos 7 días)
  node src/cli.js sources                 (revistas e impacto)
  node src/cli.js prune                   (limpieza para el plan gratuito)
  npm run usage                           (gasto de hoy en OpenAlex)`);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
