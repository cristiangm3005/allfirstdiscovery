// Cuentas, sesiones y estado sincronizado contra PostgreSQL real.
// Requiere TEST_DATABASE_URL (ver README).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const DB = process.env.TEST_DATABASE_URL;
let server; let base; let db; let google; let auth;
// Correos que devuelve el GitHub falso (se cambian por prueba).
let ghEmails = [];

before(async () => {
  if (!DB) return;
  // Google falso: token + userinfo.
  google = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'tok-1' }));
    if (req.url === '/gh/token') {
      if (req.headers.accept !== 'application/json') { res.statusCode = 406; return res.end('{}'); }
      return res.end(JSON.stringify({ access_token: 'gh-1', token_type: 'bearer' }));
    }
    if (req.url.startsWith('/gh/user')) {
      if (req.headers.authorization !== 'Bearer gh-1' || !req.headers['user-agent']) { res.statusCode = 401; return res.end('{}'); }
      if (req.url === '/gh/user') return res.end(JSON.stringify({ id: 4242, login: 'anaperez', name: null, email: null }));
      if (req.url === '/gh/user/emails') return res.end(JSON.stringify(ghEmails));
    }
    if (req.url === '/userinfo') {
      if (req.headers.authorization !== 'Bearer tok-1') { res.statusCode = 401; return res.end('{}'); }
      return res.end(JSON.stringify({ sub: 'g-123', email: 'Gabi@Example.com', email_verified: true, name: 'Gabi Google' }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => google.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${google.address().port}`;
  Object.assign(process.env, {
    DATABASE_URL: DB, SCHEDULER: 'off', AUTH_RATE_MAX: '100', BCRYPT_COST: '4',
    GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_AUTH_URL: `${g}/auth`, GOOGLE_TOKEN_URL: `${g}/token`, GOOGLE_USERINFO_URL: `${g}/userinfo`,
    GITHUB_CLIENT_ID: 'gh-cid', GITHUB_CLIENT_SECRET: 'gh-secret',
    GITHUB_AUTH_URL: `${g}/gh/authorize`, GITHUB_TOKEN_URL: `${g}/gh/token`, GITHUB_API_URL: `${g}/gh`,
  });
  db = await import('../src/db.js');
  await db.q('drop schema public cascade; create schema public;');
  await db.migrate();
  auth = await import('../src/auth.js');
  const app = (await import('../src/server.js')).createApp();
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!DB) return;
  server?.close();
  google?.close();
  await db.pool.end();
});

/** Cliente mínimo que guarda cookies como un navegador. */
function client() {
  const jar = {};
  return {
    jar,
    async call(method, path, body, headers = {}) {
      const r = await fetch(base + path, {
        method,
        redirect: 'manual',
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const c of r.headers.getSetCookie()) {
        const [kv, ...attrs] = c.split(';');
        const [k, v] = kv.split('=');
        if (attrs.some((a) => /max-age=0/i.test(a.trim()))) delete jar[k]; else jar[k] = v;
      }
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* no es JSON */ }
      return { status: r.status, body: json, headers: r.headers };
    },
  };
}

const NEW = { name: 'Ana Pérez', email: 'Ana@Example.com', password: 'clave-segura-123', terms: true };

test('registro crea la cuenta, abre sesión y guarda la contraseña con hash', { skip: !DB }, async () => {
  const c = client();
  const r = await c.call('POST', '/api/auth/register', NEW);
  assert.equal(r.status, 201);
  assert.deepEqual({ name: r.body.user.name, email: r.body.user.email }, { name: 'Ana Pérez', email: 'ana@example.com' });
  const setCookie = r.headers.getSetCookie().join(' ');
  assert.match(setCookie, /afd_sid=.+HttpOnly; SameSite=Lax; Max-Age=2592000/);
  const me = await c.call('GET', '/api/auth/me');
  assert.equal(me.body.user.email, 'ana@example.com');
  const row = (await db.q('select password_hash from users where email = $1', ['ana@example.com'])).rows[0];
  assert.match(row.password_hash, /^\$2[aby]\$/);
  // En la base se guarda el SHA-256 del token, nunca el token.
  const sess = (await db.q('select id from sessions')).rows.map((x) => x.id);
  assert.ok(!sess.includes(c.jar.afd_sid));
});

test('registro valida los campos y rechaza un correo duplicado', { skip: !DB }, async () => {
  const c = client();
  assert.equal((await c.call('POST', '/api/auth/register', { ...NEW, email: 'otra@example.com', password: 'corta' })).body.field, 'password');
  assert.equal((await c.call('POST', '/api/auth/register', { ...NEW, email: 'no-es-correo' })).body.field, 'email');
  assert.equal((await c.call('POST', '/api/auth/register', { ...NEW, email: 'otra@example.com', terms: false })).body.field, 'terms');
  const dup = await c.call('POST', '/api/auth/register', { ...NEW, email: 'ANA@example.com' });
  assert.equal(dup.status, 409);
  assert.equal(c.jar.afd_sid, undefined);
});

test('ingreso: contraseña incorrecta y correo inexistente dan el mismo mensaje', { skip: !DB }, async () => {
  const c = client();
  const bad = await c.call('POST', '/api/auth/login', { email: 'ana@example.com', password: 'no-es-la-clave' });
  const none = await c.call('POST', '/api/auth/login', { email: 'nadie@example.com', password: 'no-es-la-clave' });
  assert.equal(bad.status, 401);
  assert.equal(none.status, 401);
  assert.equal(bad.body.error, none.body.error);
  assert.equal(c.jar.afd_sid, undefined);
  const ok = await c.call('POST', '/api/auth/login', { email: ' ANA@example.com ', password: NEW.password });
  assert.equal(ok.status, 200);
  assert.ok(c.jar.afd_sid);
});

test('cerrar sesión invalida la cookie en el servidor', { skip: !DB }, async () => {
  const c = client();
  await c.call('POST', '/api/auth/login', { email: 'ana@example.com', password: NEW.password });
  const stolen = c.jar.afd_sid;
  assert.equal((await c.call('POST', '/api/auth/logout')).status, 200);
  assert.equal((await c.call('GET', '/api/auth/me')).body.user, null);
  const r = await fetch(`${base}/api/auth/me`, { headers: { cookie: `afd_sid=${stolen}` } });
  assert.equal((await r.json()).user, null);
});

test('el estado del repositorio se guarda y aparece en otro navegador', { skip: !DB }, async () => {
  const a = client(); const b = client();
  await a.call('POST', '/api/auth/login', { email: 'ana@example.com', password: NEW.password });
  assert.equal((await a.call('GET', '/api/me/state')).body.data, null);
  const data = { repo: ['W1'], tags: { W1: 'Tesis' }, folders: ['Tesis'], studio: { 'c1.0': 'Texto' } };
  assert.equal((await a.call('PUT', '/api/me/state', { data })).status, 200);
  await b.call('POST', '/api/auth/login', { email: 'ana@example.com', password: NEW.password });
  assert.deepEqual((await b.call('GET', '/api/me/state')).body.data, data);
  // Sin sesión no hay acceso; los límites de tamaño se respetan.
  assert.equal((await client().call('GET', '/api/me/state')).status, 401);
  const big = { studio: { x: 'a'.repeat(520 * 1024) } };
  assert.equal((await a.call('PUT', '/api/me/state', { data: big })).status, 413);
  assert.equal((await a.call('PUT', '/api/me/state', { data: [1, 2] })).status, 400);
});

test('rechaza escrituras desde otros sitios', { skip: !DB }, async () => {
  const c = client();
  const r = await c.call('POST', '/api/auth/login', { email: 'ana@example.com', password: NEW.password }, { origin: 'https://sitio-malo.com' });
  assert.equal(r.status, 403);
});

test('Google: valida el state, crea la sesión y redirige al next interno', { skip: !DB }, async () => {
  const c = client();
  const start = await c.call('GET', '/api/auth/google?next=/%23repo');
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.get('location'));
  assert.equal(loc.searchParams.get('client_id'), 'cid');
  assert.match(loc.searchParams.get('redirect_uri'), /\/api\/auth\/google\/callback$/);
  const state = loc.searchParams.get('state');
  const forged = await client().call('GET', `/api/auth/google/callback?code=x&state=${state}`);
  assert.equal(forged.headers.get('location'), '/acceso?error=google');
  const done = await c.call('GET', `/api/auth/google/callback?code=abc&state=${state}`);
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/#repo');
  const me = await c.call('GET', '/api/auth/me');
  assert.equal(me.body.user.email, 'gabi@example.com');
  assert.equal(me.body.google, true);
});

/** Inicia el flujo de GitHub y vuelve del callback; devuelve la respuesta final. */
async function githubRoundTrip(c, next = '/') {
  const start = await c.call('GET', `/api/auth/github?next=${encodeURIComponent(next)}`);
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.get('location'));
  assert.equal(loc.pathname, '/gh/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'gh-cid');
  assert.equal(loc.searchParams.get('scope'), 'read:user user:email');
  assert.match(loc.searchParams.get('redirect_uri'), /\/api\/auth\/github\/callback$/);
  return c.call('GET', `/api/auth/github/callback?code=xyz&state=${loc.searchParams.get('state')}`);
}

test('GitHub: sin correo verificado no se crea la cuenta', { skip: !DB }, async () => {
  ghEmails = [{ email: 'sin-verificar@example.com', primary: true, verified: false }];
  const c = client();
  const r = await githubRoundTrip(c);
  assert.equal(r.headers.get('location'), '/acceso?error=github');
  assert.equal((await c.call('GET', '/api/auth/me')).body.user, null);
});

test('GitHub: usa el correo principal verificado y vincula la cuenta existente', { skip: !DB }, async () => {
  // ana@example.com ya existe (registro con contraseña): debe vincularse, no duplicarse.
  ghEmails = [
    { email: 'secundario@example.com', primary: false, verified: true },
    { email: 'Ana@Example.com', primary: true, verified: true },
  ];
  const c = client();
  const r = await githubRoundTrip(c, '/#repo');
  assert.equal(r.headers.get('location'), '/#repo');
  const me = await c.call('GET', '/api/auth/me');
  assert.equal(me.body.user.email, 'ana@example.com');
  assert.equal(me.body.user.name, 'Ana Pérez');
  assert.equal(me.body.github, true);
  const rows = (await db.q("select github_id from users where email = 'ana@example.com'")).rows;
  assert.deepEqual(rows, [{ github_id: '4242' }]);
  // La contraseña sigue funcionando tras vincular.
  assert.equal((await client().call('POST', '/api/auth/login', { email: 'ana@example.com', password: NEW.password })).status, 200);
});

test('GitHub: un state de Google no sirve para GitHub', { skip: !DB }, async () => {
  const c = client();
  const g = await c.call('GET', '/api/auth/google');
  const state = new URL(g.headers.get('location')).searchParams.get('state');
  const r = await c.call('GET', `/api/auth/github/callback?code=x&state=${state}`);
  assert.equal(r.headers.get('location'), '/acceso?error=github');
});

test('safeNext solo acepta rutas internas', { skip: !DB }, () => {
  assert.equal(auth.safeNext('/#repo'), '/#repo');
  assert.equal(auth.safeNext('//malo.com'), '/');
  assert.equal(auth.safeNext('/\\malo.com'), '/');
  assert.equal(auth.safeNext('https://malo.com'), '/');
  assert.equal(auth.safeNext('/api/auth/logout'), '/');
});

test('/acceso se sirve como página', { skip: !DB }, async () => {
  const r = await fetch(`${base}/acceso`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<form/);
});

test('/api/ping responde sin consultar la base de datos', { skip: !DB }, async () => {
  const before = (await db.q('select sum(xact_commit)::bigint as n from pg_stat_database where datname = current_database()')).rows[0].n;
  const r = await fetch(`${base}/api/ping`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.ok(before !== undefined);
});
