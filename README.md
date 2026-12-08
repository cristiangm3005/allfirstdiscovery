# AllFirstDiscovery — servidor y plataforma

Plataforma de inteligencia científica diaria. Cada noche descarga desde **OpenAlex** los artículos y revisiones publicados en los últimos días, en todas las disciplinas, los guarda en una base de datos propia y los sirve a la interfaz AllFirstDiscovery: Daily Feed, Deep Reader, Research Studio y Repositorio.

OpenAlex es un catálogo abierto (licencia CC0) con más de 250 millones de trabajos académicos. Integra Crossref, PubMed, repositorios institucionales y otras fuentes, así que un solo proveedor cubre todas las áreas. Crossref se usa además como respaldo para recuperar abstracts que OpenAlex no tiene.

---

## Cómo funciona

**1. Ingesta diaria (06:15 UTC, configurable).**
- El servidor pide a OpenAlex todos los `article` y `review` cuya fecha de publicación coincide con cada uno de los últimos 7 días.
- Repasa siete días y no solo ayer porque muchos registros llegan a OpenAlex con días de retraso. Cada pasada actualiza los existentes y agrega los nuevos.
- Recorre los resultados con cursor, de a 100 por página, y respeta los límites de OpenAlex: reintenta automáticamente ante errores 429 y 5xx.

**2. Revistas e impacto estimado.**
- Después de cada ingesta descarga los datos de las revistas nuevas (cada 30 días refresca las existentes).
- Calcula su percentil según el promedio de citas a 2 años (`2yr_mean_citedness` de OpenAlex) y asigna un nivel: Top 1 %, Q1, Q2, Q3 o Q4.
- **Es una estimación propia y no reemplaza a los cuartiles oficiales de JCR o SJR.** La interfaz lo indica como «(est.)».

**3. Base de datos (PostgreSQL).**
- Guarda papers, revistas y referencias, con búsqueda de texto completo que ignora acentos.
- Cachea los textos completos y los análisis ya generados, para no pagar dos veces por lo mismo.

**4. API REST + interfaz.**
- El mismo servidor entrega la página y los datos en `/api/...`.
- Si la página no encuentra el servidor (por ejemplo, abierta como archivo suelto o como artifact), entra sola en **modo demostración** con papers ficticios.

**5. Deep Reader con anatomía real.**
- Para millones de papers de acceso abierto, OpenAlex ofrece el texto completo ya estructurado por GROBID (formato TEI).
- El servidor lo descarga **solo cuando alguien abre el paper** (cuesta USD 0,01) y lo clasifica en Introduction, Methods, Results, Discussion, figuras y referencias.
- Desde ahí el lector subraya y sincroniza los dos paneles con el texto real.
- Si no hay texto completo, se muestra el abstract con enlaces a la revista y al PDF abierto.

**6. Análisis con IA (opcional).**
- Si configuras `ANTHROPIC_API_KEY`, el Deep Reader muestra «Generar análisis con IA».
- El análisis responde cada sección del paper usando solo su texto y queda guardado.
- Sin clave, el panel izquierdo usa una extracción automática de frases clave.

---

## Requisitos

- Docker y Docker Compose. También funciona sin Docker con Node.js 20 o superior y PostgreSQL 14 o superior, con la extensión `unaccent`.
- Una **API key gratuita de OpenAlex**, obligatoria desde el 13 de febrero de 2026. Se crea en https://openalex.org/settings/api.
- Un correo para el «polite pool» de Crossref.

## Puesta en marcha local

```bash
cp .env.example .env          # pega tu OPENALEX_API_KEY y tu correo en CROSSREF_MAILTO
docker compose up -d --build  # levanta PostgreSQL + la app en http://localhost:3000
docker compose exec app node src/cli.js ingest --days 3   # primera carga (tarda unos minutos)
```

Abre http://localhost:3000. Desde ahí la ingesta corre sola cada día.

Sin Docker:

```bash
npm install
npm run migrate
npm run ingest -- --days 3
npm start
```

### Comandos útiles

- `npm run ingest -- --date 2026-11-26` ingesta un día puntual.
- `npm run ingest -- --days 7` ingesta los últimos 7 días.
- `node src/cli.js sources` actualiza las revistas y recalcula el impacto.
- `npm run usage` muestra cuánto presupuesto de OpenAlex se gastó hoy.
- `POST /api/admin/ingest` con `Authorization: Bearer <ADMIN_TOKEN>` lanza una ingesta desde fuera (por ejemplo, desde un cron del hosting).

---

## Publicarlo en internet

**Opción gratuita recomendada: Oracle Cloud Always Free.** Sigue la guía paso a paso en [`deploy/oracle/GUIA.md`](deploy/oracle/GUIA.md). El script `deploy/oracle/setup.sh` instala todo, activa HTTPS y programa respaldos diarios.

Otras opciones de pago:

Cualquier servicio que ejecute Docker y ofrezca PostgreSQL sirve. Por ejemplo: Railway, Render o Fly.io, o un VPS (DigitalOcean, Hetzner, AWS Lightsail) con `docker compose`.

1. Crea una base PostgreSQL administrada y copia su URL en `DATABASE_URL`.
2. Despliega este repositorio con el `Dockerfile` incluido y carga las variables de `.env.example`.
3. Ejecuta una vez `node src/cli.js ingest --days 7`.
4. Apunta tu dominio (por ejemplo, `app.allfirstdiscovery.com`) al servicio.

**Usarlo dentro de WordPress.** Si quieres la interfaz en tu sitio, sube `public/index.html` (o insértalo en una página) y escribe la URL del servidor en la etiqueta `<meta name="afd-api" content="https://api.tudominio.cl">`. En el servidor, pon `CORS_ORIGIN=https://tusitio.cl`.

**Dimensionamiento.**
- Con 7 días de ventana, la base crece del orden de un millón de papers por año.
- Un servidor pequeño (1 vCPU, 1–2 GB RAM) más una base con 10–20 GB alcanza para empezar.
- Conviene programar respaldos diarios de PostgreSQL.

---

## Costos y límites de OpenAlex

La clave gratuita incluye **USD 1 de uso por día**, que se renueva a medianoche UTC. Los precios oficiales son:

- Una página de resultados (hasta 100 papers) cuesta USD 0,0001.
- Una búsqueda por texto cuesta USD 0,001.
- Un texto completo cuesta USD 0,01.
- Consultar un paper por ID no tiene costo.

Estimación de uso:

- **Ingesta diaria:** si un día de publicación tiene unos 20.000 artículos, son unas 200 páginas, alrededor de USD 0,02. La ventana de 7 días cuesta unos USD 0,15 diarios.
- **El resto del saldo** se usa en búsquedas en vivo y textos completos. Por ejemplo, 300 búsquedas más 30 textos completos nuevos al día. Cada texto completo se descarga una sola vez y queda en caché.
- **Freno automático:** el servidor lleva la cuenta del gasto y se detiene antes de pasarse. La ingesta usa como máximo la mitad del presupuesto (`OPENALEX_INGEST_SHARE`), para que siempre quede saldo para los usuarios.
- **Más volumen:** si necesitas más, OpenAlex vende saldo prepagado y planes de miembro. Para cargar el catálogo completo histórico, el camino correcto es su snapshot gratuito en S3, no la API.

---

## Aspectos legales que debes decidir

- **Metadatos** (títulos, autores, revistas, citas): OpenAlex los publica con licencia CC0, de uso libre.
- **Abstracts:** OpenAlex no entrega el texto plano «por razones legales» y lo da como índice invertido. Esta plataforma lo reconstruye para mostrarlo, como hacen muchos buscadores académicos. Si prefieres no mostrarlos, usa `SHOW_ABSTRACTS=false`.
- **Texto completo:** por defecto solo se muestra cuando la licencia es Creative Commons (`FULLTEXT_REQUIRE_CC=true`). Si no lo es, el lector muestra enlaces a la fuente original.
- **Análisis con IA:** se marca siempre como generado automáticamente y para verificar contra el paper.

Antes de lanzar comercialmente, conviene que un abogado revise estos puntos y los términos de uso de OpenAlex y Crossref.

---

## Evitar la pantalla "el servicio se está activando"

Render Free apaga el servicio tras ~15 minutos sin visitas y, al volver, muestra su propia pantalla mientras lo enciende (30 s a 1 min). Dos medidas:

- **Latido cada 10 minutos** (`.github/workflows/mantener-despierto.yml`): GitHub Actions visita `/api/ping`, que no toca la base de datos, así Neon sigue suspendiéndose y no gasta horas de cómputo. Las 750 horas gratis de Render alcanzan para un servicio encendido todo el mes. GitHub desactiva las tareas programadas de repos públicos tras 60 días sin actividad: si pasa, reactívala en la pestaña Actions.
- **La app espera al servidor**: si tarda, muestra "Despertando el servidor…" y reintenta hasta 75 s antes de pasar al modo demostración.

La solución definitiva es el plan pago de Render (no duerme).

## Cuentas de clientes

Los visitantes pueden usar todo como invitados; al crear una cuenta en `/acceso`, su Repositorio, extractos y Research Studio se guardan en el servidor y aparecen en cualquier navegador.

- **Registro e ingreso** con correo y contraseña (bcrypt, mínimo 10 caracteres). Las sesiones viven en PostgreSQL (tabla `sessions`, solo el SHA-256 del token) y duran 30 días en una cookie `afd_sid` HttpOnly, Secure y SameSite=Lax.
- **Sincronización**: la primera vez que alguien ingresa en un navegador, lo que tenía guardado se suma a lo del servidor sin perder nada; luego cada cambio se sube 2 s después de hacerse. Al cerrar sesión se borra la copia local.
- **Google** (opcional): crea un ID de cliente OAuth tipo "Aplicación web" en Google Cloud, agrega como URI de redireccionamiento `https://allfirstdiscovery.com/api/auth/google/callback` y define `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`. Sin ellas, el botón no aparece.
- **GitHub** (opcional): en github.com → Settings → Developer settings → OAuth Apps → *New OAuth App*, usa `https://allfirstdiscovery.com` como *Homepage URL* y `https://allfirstdiscovery.com/api/auth/github/callback` como *Authorization callback URL*; luego define `GITHUB_CLIENT_ID` y `GITHUB_CLIENT_SECRET`. Se usa el correo principal verificado de la cuenta de GitHub; si ya existe una cuenta con ese correo, se vincula en vez de duplicarse.
- **Video de la portada**: `sh deploy/media.sh` descarga el video a `public/media/` y genera su poster. Mientras no exista, la página lo carga desde CloudFront.
- Antes de abrir el registro al público, publica `/privacidad` y `/terminos` (la casilla de registro enlaza a ambas).

Endpoints: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET|PUT /api/me/state`, `GET /api/auth/google`, `GET /api/auth/github`.

## API

Todos los endpoints devuelven JSON.

- `GET /api/health`: estado del servidor, última fecha con datos, total de papers y si el análisis con IA está activo.
- `GET /api/feed?date=AAAA-MM-DD&sources=S1,S2&fields=...&tier=all|q1|top&limit=30&offset=0`: papers de un día ordenados por impacto, con facetas (revistas, áreas, niveles) y conteos de los 7 días previos.
- `GET /api/search?q=...&live=auto|0|1`: búsqueda en todas las fechas. Con `auto`, si la base tiene menos de 10 resultados consulta OpenAlex en vivo y guarda lo nuevo.
- `GET /api/calendar?month=AAAA-MM`: cantidad de papers por día del mes.
- `GET /api/works/W123`: detalle del paper con referencias resueltas. Si falta el abstract, lo intenta con Crossref.
- `GET /api/works/W123/fulltext`: texto completo por secciones, figuras y referencias (con caché y control de licencia).
- `POST /api/works/W123/analysis`: análisis con IA por sección (requiere `ANTHROPIC_API_KEY`).
- `GET /api/usage`: gasto del día en OpenAlex.

---

## Pruebas

```bash
# Requiere un PostgreSQL de prueba vacío
TEST_DATABASE_URL=postgres://usuario@localhost:5432/afd_test npm test
```

Las pruebas usan un OpenAlex simulado con el formato de respuesta oficial. Cubren:

- La reconstrucción de abstracts.
- La paginación con cursor.
- Los reintentos ante 429.
- El cálculo de impacto.
- El feed con facetas.
- La búsqueda local y en vivo.
- La recuperación de abstracts desde Crossref.
- El texto completo con caché y control de licencia.
- El corte por presupuesto.

---

## Próximos pasos sugeridos

- **Cuentas de usuario.** Hoy el repositorio, los extractos y la investigación de cada persona se guardan en su navegador. Para que estén en cualquier dispositivo, hay que agregar inicio de sesión y guardarlos en el servidor.
- **Alertas diarias por correo** según los temas de cada usuario.
- **Exportación real a PDF y DOCX** generada en el servidor.
- **Carga del snapshot completo de OpenAlex**, si se quiere búsqueda histórica sin depender de la API en vivo.
