import 'dotenv/config';

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : !/^(0|false|no|off)$/i.test(v));

export const config = {
  port: num(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://afd:afd@localhost:5432/afd',
  corsOrigin: process.env.CORS_ORIGIN || '*',

  openalex: {
    base: process.env.OPENALEX_BASE || 'https://api.openalex.org',
    key: process.env.OPENALEX_API_KEY || '',
    // OpenAlex permite hasta 30 req/s con clave gratuita; vamos holgados.
    maxRps: num(process.env.OPENALEX_MAX_RPS, 8),
    // Presupuesto diario en USD (la clave gratuita trae 1 USD/día).
    dailyBudgetUsd: num(process.env.OPENALEX_DAILY_BUDGET_USD, 1),
    // Fracción del presupuesto que puede gastar la ingesta; el resto queda para búsquedas en vivo y textos completos.
    ingestShare: num(process.env.OPENALEX_INGEST_SHARE, 0.5),
  },

  crossref: {
    base: process.env.CROSSREF_BASE || 'https://api.crossref.org',
    mailto: process.env.CROSSREF_MAILTO || '',
  },

  ingest: {
    // Cuántos días hacia atrás se re-ingestan cada noche (los registros llegan con retraso).
    windowDays: num(process.env.INGEST_WINDOW_DAYS, 7),
    cron: process.env.INGEST_CRON || '15 6 * * *', // 06:15 UTC
    types: (process.env.INGEST_TYPES || 'article,review').split(',').map((s) => s.trim()).filter(Boolean),
    scheduler: bool(process.env.SCHEDULER, true),
    onStart: bool(process.env.INGEST_ON_START, false),
    // Plan gratuito (Neon 1 GB): niveles de impacto que se conservan (vacío = todos).
    keepTiers: (process.env.INGEST_KEEP_TIERS || '').split(',').map((s) => s.trim()).filter(Boolean),
  },

  retention: {
    // Días de papers que se conservan según fecha de publicación (0 = sin límite).
    days: num(process.env.RETENTION_DAYS, 0),
    // Freno de tamaño de la base en MB (0 = sin freno).
    maxDbMb: num(process.env.MAX_DB_MB, 0),
  },

  fulltext: {
    // Solo mostrar texto completo cuando la licencia es Creative Commons.
    requireCC: bool(process.env.FULLTEXT_REQUIRE_CC, true),
  },

  analysis: {
    anthropicKey: process.env.ANTHROPIC_API_KEY || '',
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    base: process.env.ANTHROPIC_BASE || 'https://api.anthropic.com',
  },

  showAbstracts: bool(process.env.SHOW_ABSTRACTS, true),

  auth: {
    // URL pública del sitio (para el regreso de Google). Vacío = se deduce de la petición.
    publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
    sessionDays: num(process.env.SESSION_DAYS, 30),
    // Intentos de registro / ingreso por minuto, por IP y por correo.
    rateMax: num(process.env.AUTH_RATE_MAX, 5),
    // Cookie "Secure": auto = solo cuando la petición llega por HTTPS (Render siempre lo hace).
    cookieSecure: process.env.COOKIE_SECURE || 'auto',
    bcryptCost: num(process.env.BCRYPT_COST, 12),
    stateMaxBytes: num(process.env.STATE_MAX_KB, 500) * 1024,
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
      authUrl: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
      userinfoUrl: process.env.GOOGLE_USERINFO_URL || 'https://openidconnect.googleapis.com/v1/userinfo',
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID || '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
      authUrl: process.env.GITHUB_AUTH_URL || 'https://github.com/login/oauth/authorize',
      tokenUrl: process.env.GITHUB_TOKEN_URL || 'https://github.com/login/oauth/access_token',
      apiUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
    },
  },
};
