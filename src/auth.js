// Cuentas de clientes: registro, ingreso, sesiones en PostgreSQL, ingreso con Google y GitHub, y estado sincronizado.
import crypto from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { q } from './db.js';

const COOKIE = 'afd_sid';
const OAUTH_COOKIE = 'afd_oauth';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const GENERIC_LOGIN_ERROR = 'Correo o contraseña incorrectos.';
// Hash de relleno: el ingreso con un correo inexistente tarda lo mismo que con uno real.
const DUMMY_HASH = bcrypt.hashSync('afd-relleno-no-es-una-clave', 10);

const ghHeaders = (token) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'AllFirstDiscovery',
  'x-github-api-version': '2022-11-28',
});

/** Proveedores de ingreso social. Cada uno devuelve { sub, email, name } con el correo ya verificado, o null. */
const PROVIDERS = {
  google: {
    label: 'Google',
    column: 'google_sub',
    cfg: () => config.auth.google,
    enabled: () => !!(config.auth.google.clientId && config.auth.google.clientSecret),
    authParams: { response_type: 'code', scope: 'openid email profile', prompt: 'select_account' },
    async profile(token) {
      const r = await fetch(config.auth.google.userinfoUrl, { headers: { authorization: `Bearer ${token}` } });
      const info = await r.json();
      const email = String(info.email || '').toLowerCase();
      if (!r.ok || !info.sub || !EMAIL_RE.test(email) || info.email_verified !== true) return null;
      return { sub: String(info.sub), email, name: String(info.name || email.split('@')[0]) };
    },
  },
  github: {
    label: 'GitHub',
    column: 'github_id',
    cfg: () => config.auth.github,
    enabled: () => !!(config.auth.github.clientId && config.auth.github.clientSecret),
    authParams: { scope: 'read:user user:email', allow_signup: 'true' },
    async profile(token) {
      const api = config.auth.github.apiUrl;
      const ur = await fetch(`${api}/user`, { headers: ghHeaders(token) });
      const u = await ur.json();
      if (!ur.ok || !u.id) return null;
      // El correo público puede faltar o no estar verificado: se usa el principal verificado.
      const er = await fetch(`${api}/user/emails`, { headers: ghHeaders(token) });
      const emails = er.ok ? await er.json() : [];
      const pick = Array.isArray(emails) ? (emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified)) : null;
      const email = String(pick?.email || '').toLowerCase();
      if (!EMAIL_RE.test(email)) return null;
      return { sub: String(u.id), email, name: String(u.name || u.login || email.split('@')[0]) };
    },
  },
};
export const googleEnabled = () => PROVIDERS.google.enabled();
export const githubEnabled = () => PROVIDERS.github.enabled();

/** Busca la cuenta por el id del proveedor; si no, vincula la del mismo correo (ya verificado) o crea una nueva. */
async function upsertSocialUser(column, { sub, email, name }) {
  const found = (await q(`select id from users where ${column} = $1`, [sub])).rows[0];
  if (found) return found.id;
  const row = (await q(
    `insert into users (email, name, ${column}, email_verified_at) values ($1, $2, $3, now())
     on conflict (email) do update set ${column} = excluded.${column},
       email_verified_at = coalesce(users.email_verified_at, now())
     returning id`, [email, name.slice(0, 80), sub])).rows[0];
  return row.id;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

/** Solo rutas internas: evita redirecciones abiertas hacia otros dominios. */
export function safeNext(v) {
  const s = String(v || '');
  return /^\/(?![/\\])[^\s]*$/.test(s) && !s.startsWith('/api/') ? s : '/';
}

const isSecure = (req) => (config.auth.cookieSecure === 'auto' ? req.secure : !/^(0|false|no|off)$/i.test(config.auth.cookieSecure));

function cookie(req, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isSecure(req)) parts.push('Secure');
  return parts.join('; ');
}

function appendCookie(res, value) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, value) : value);
}

// Limitador en memoria con limpieza periódica (Render Free corre una sola instancia).
function limiter(windowMs) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const fresh = arr.filter((t) => now - t < windowMs);
      if (fresh.length) hits.set(k, fresh); else hits.delete(k);
    }
  }, windowMs);
  timer.unref();
  return (keys) => {
    const now = Date.now();
    const max = config.auth.rateMax;
    const lists = keys.map((k) => (hits.get(k) || []).filter((t) => now - t < windowMs));
    if (lists.some((l) => l.length >= max)) return false;
    keys.forEach((k, i) => { lists[i].push(now); hits.set(k, lists[i]); });
    return true;
  };
}

async function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const days = config.auth.sessionDays;
  await q(`insert into sessions (id, user_id, expires_at) values ($1, $2, now() + ($3 || ' days')::interval)`, [sha256(token), userId, String(days)]);
  // Limpieza oportunista de sesiones vencidas.
  q('delete from sessions where expires_at < now()').catch(() => {});
  appendCookie(res, cookie(req, COOKIE, token, days * 86400));
}

/** Devuelve el usuario de la cookie de sesión, o null. */
export async function currentUser(req) {
  if (req.afdUser !== undefined) return req.afdUser;
  const token = parseCookies(req.headers.cookie)[COOKIE];
  req.afdUser = null;
  if (!token || token.length > 100) return null;
  const r = await q(
    `select u.id, u.email, u.name, u.created_at, s.id as sid from sessions s join users u on u.id = s.user_id
     where s.id = $1 and s.expires_at > now()`, [sha256(token)]);
  if (r.rows[0]) {
    const { sid, ...user } = r.rows[0];
    req.afdUser = { ...user, id: String(user.id) };
    req.afdSid = sid;
  }
  return req.afdUser;
}

const publicUser = (u) => ({ id: String(u.id), name: u.name, email: u.email });

function baseUrl(req) {
  return config.auth.publicUrl || `${req.protocol}://${req.get('host')}`;
}

/** Rechaza POST/PUT de otros sitios (además de SameSite=Lax en la cookie). */
function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (!origin) return next();
  let host;
  try { host = new URL(origin).host; } catch { return res.status(403).json({ error: 'Origen no permitido.' }); }
  const allowed = config.corsOrigin.split(',').map((s) => s.trim()).filter((s) => s && s !== '*');
  if (host === req.get('host') || allowed.includes(origin)) return next();
  return res.status(403).json({ error: 'Origen no permitido.' });
}

export function authRouter() {
  const r = express.Router();
  const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);
  const registerLimit = limiter(60_000);
  const loginLimit = limiter(60_000);

  r.post('/auth/register', sameOrigin, wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!registerLimit([`ip:${req.ip}`, `em:${email}`])) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: 'Escribe tu nombre (2 a 80 caracteres).', field: 'name' });
    if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Escribe un correo válido.', field: 'email' });
    if (password.length < 10 || password.length > 200) return res.status(400).json({ error: 'La contraseña debe tener al menos 10 caracteres.', field: 'password' });
    if (req.body?.terms !== true) return res.status(400).json({ error: 'Debes aceptar la política de privacidad y los términos.', field: 'terms' });
    const hash = await bcrypt.hash(password, config.auth.bcryptCost);
    const ins = await q(
      'insert into users (email, name, password_hash) values ($1, $2, $3) on conflict (email) do nothing returning id, email, name',
      [email, name, hash]);
    if (!ins.rows[0]) return res.status(409).json({ error: 'Ya existe una cuenta con ese correo. Inicia sesión.', field: 'email' });
    await createSession(req, res, ins.rows[0].id);
    res.status(201).json({ user: publicUser(ins.rows[0]) });
  }));

  r.post('/auth/login', sameOrigin, wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!loginLimit([`ip:${req.ip}`, `em:${email}`])) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
    if (!email || !password || password.length > 200) return res.status(400).json({ error: GENERIC_LOGIN_ERROR });
    const u = (await q('select id, email, name, password_hash from users where email = $1', [email])).rows[0];
    const ok = await bcrypt.compare(password, u?.password_hash || DUMMY_HASH);
    if (!u || !u.password_hash || !ok) return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    await createSession(req, res, u.id);
    res.json({ user: publicUser(u) });
  }));

  r.post('/auth/logout', sameOrigin, wrap(async (req, res) => {
    await currentUser(req);
    if (req.afdSid) await q('delete from sessions where id = $1', [req.afdSid]);
    appendCookie(res, cookie(req, COOKIE, '', 0));
    res.json({ ok: true });
  }));

  r.get('/auth/me', wrap(async (req, res) => {
    const u = await currentUser(req);
    res.set('Cache-Control', 'no-store');
    res.json({ user: u ? publicUser(u) : null, google: googleEnabled(), github: githubEnabled() });
  }));

  // ---------- Ingreso social: Google y GitHub (OAuth 2.0, flujo de código en el servidor) ----------
  for (const [name, prov] of Object.entries(PROVIDERS)) {
    r.get(`/auth/${name}`, (req, res) => {
      if (!prov.enabled()) return res.status(404).json({ error: `El ingreso con ${prov.label} no está configurado.` });
      const state = crypto.randomBytes(24).toString('base64url');
      appendCookie(res, cookie(req, OAUTH_COOKIE, `${name}|${state}|${safeNext(req.query.next)}`, 600));
      const url = new URL(prov.cfg().authUrl);
      url.search = new URLSearchParams({
        client_id: prov.cfg().clientId,
        redirect_uri: `${baseUrl(req)}/api/auth/${name}/callback`,
        state,
        ...prov.authParams,
      }).toString();
      res.redirect(302, url.toString());
    });

    r.get(`/auth/${name}/callback`, wrap(async (req, res) => {
      const fail = () => res.redirect(302, `/acceso?error=${name}`);
      if (!prov.enabled()) return fail();
      const [cProv, state, ...rest] = (parseCookies(req.headers.cookie)[OAUTH_COOKIE] || '').split('|');
      appendCookie(res, cookie(req, OAUTH_COOKIE, '', 0));
      if (cProv !== name || !state || !req.query.code || !safeEqual(state, req.query.state || '')) return fail();
      try {
        const cfg = prov.cfg();
        const tok = await fetch(cfg.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            code: String(req.query.code),
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            redirect_uri: `${baseUrl(req)}/api/auth/${name}/callback`,
            grant_type: 'authorization_code',
          }),
        });
        const t = await tok.json();
        if (!tok.ok || !t.access_token) return fail();
        const profile = await prov.profile(t.access_token);
        if (!profile) return fail();
        const userId = await upsertSocialUser(prov.column, profile);
        await createSession(req, res, userId);
        return res.redirect(302, safeNext(rest.join('|')));
      } catch (e) {
        console.error(`${name} oauth:`, e.message);
        return fail();
      }
    }));
  }

  // ---------- Estado sincronizado del Repositorio ----------
  const needUser = (req, res, next) => {
    currentUser(req).then((u) => {
      if (!u) return res.status(401).json({ error: 'Inicia sesión para sincronizar tu repositorio.' });
      next();
    }, next);
  };

  r.get('/me/state', needUser, wrap(async (req, res) => {
    const s = (await q('select data, updated_at from user_state where user_id = $1', [req.afdUser.id])).rows[0];
    res.set('Cache-Control', 'no-store');
    res.json({ data: s?.data || null, updatedAt: s?.updated_at || null });
  }));

  r.put('/me/state', sameOrigin, needUser, wrap(async (req, res) => {
    const data = req.body?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'Falta el estado a guardar.' });
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > config.auth.stateMaxBytes) return res.status(413).json({ error: 'El repositorio supera el máximo de 500 KB.' });
    const s = await q(
      `insert into user_state (user_id, data, updated_at) values ($1, $2::jsonb, now())
       on conflict (user_id) do update set data = excluded.data, updated_at = now() returning updated_at`,
      [req.afdUser.id, json]);
    res.json({ ok: true, updatedAt: s.rows[0].updated_at });
  }));

  return r;
}
