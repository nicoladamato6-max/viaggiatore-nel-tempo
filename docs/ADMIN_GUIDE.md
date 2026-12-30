# Viaggiatore nel Tempo — Admin & Maintenance Guide

> **Versione:** 1.0 — Novembre 2026
> **Audience:** Owner (Nicola D'Amato), team esterno, agente AI per AMS automatizzata
> **AI-ready:** Questo documento e' progettato come knowledge base per sessioni Claude Code.
> Carica questo file come contesto all'inizio di ogni sessione AMS.

---

## Indice

1. [Panoramica architettura](#1-panoramica-architettura)
2. [Infrastruttura Cloudflare Pages](#2-infrastruttura-cloudflare-pages)
3. [Supabase - Auth e Database](#3-supabase--auth-e-database)
4. [API esterne - Sorgenti media e dati](#4-api-esterne)
5. [AI - Backend LLM](#5-ai--backend-llm)
6. [GitHub - Repository e CI/CD](#6-github--repository-e-cicd)
7. [Runbook operativo](#7-runbook-operativo)
8. [Troubleshooting](#8-troubleshooting)
9. [Checklist pre-commercializzazione](#9-checklist-pre-commercializzazione)

---

## 1. Panoramica architettura

### 1.1 Stack tecnologico

| Layer | Tecnologia | Versione | Ruolo |
|-------|-----------|---------|-------|
| Frontend | React | 19 | SPA, componenti UI |
| Build | Vite | 6+ | Bundler, dev server |
| Linguaggio | TypeScript | 5 strict | Tutto il codice |
| Globo 3D | CesiumJS | latest | Rendering globo interattivo |
| Animazioni | Framer Motion | latest | Transizioni UI |
| Hosting | Cloudflare Pages | - | CDN + SSR-like Functions |
| Backend | CF Pages Functions | - | API serverless (TypeScript) |
| Auth + DB | Supabase | - | Auth, Postgres, RLS |
| KV Cache | Cloudflare KV | - | Cache eventi Wikidata |
| AI primario | Groq | - | Chat LLM (entity-chat) |
| AI fallback | Cloudflare Workers AI | - | Summarize + fallback chat |
| Terrain tiles | MapTiler | - | Tile server 3D terrain |
| Mappe storiche | GPlates Web Service | - | Paleografia / AWMC |

### 1.2 Diagramma a blocchi

```
+-------------------------------------------------------------+
|                        BROWSER                              |
|  React SPA + CesiumJS + Framer Motion + tsParticles         |
|  +------------+ +----------+ +----------+ +-------------+   |
|  | App.tsx    | |InfoPanel | | EraGuide | |TimeMachine  |   |
|  | (globo)    | |(wiki+AI) | |(AI guide)| |(AI briefing)|   |
|  +------------+ +----------+ +----------+ +-------------+   |
|  +-----------------------------------------------------+    |
|  | BridgeConsole (timeline + search + controlli)       |    |
|  +-----------------------------------------------------+    |
+---------------------------+---------------------------------+
                            | HTTPS
+---------------------------v---------------------------------+
|                 CLOUDFLARE PAGES CDN                        |
|  viaggiatore-nel-tempo.pages.dev  (branch: main)            |
|  test-viaggiatore-nel-tempo.pages.dev (branch: staging)     |
|                                                             |
|  +------------------ Pages Functions ------------------+   |
|  | POST /api/entity-chat   -> Groq LLM -> CF AI fallback|   |
|  | POST /api/summarize     -> CF AI -> Claude -> GPT    |   |
|  | GET  /api/entity-media  -> 8 sorgenti media parallele|   |
|  | GET  /api/events        -> KV cache (Wikidata)       |   |
|  | POST /api/refresh       -> Wikidata SPARQL -> KV     |   |
|  | GET  /tiles/[[path]]    -> proxy DARE tiles          |   |
|  | GET  /awmc/[[path]]     -> proxy AWMC tiles          |   |
|  +------------------------------------------------------+   |
+---------------------------+---------------------------------+
                            |
        +-------------------+-------------------+
        |                   |                   |
+-------v------+  +---------v-------+  +--------v--------+
|   SUPABASE   |  |  GROQ API       |  |  EXTERNAL APIs  |
|  Auth+DB     |  |  LLM Chat       |  |  YouTube        |
|  Postgres    |  |                 |  |  Europeana      |
|  RLS         |  |  CF Workers AI  |  |  Smithsonian    |
|  profiles    |  |  (fallback)     |  |  DPLA           |
|  search_logs |  |                 |  |  Wikimedia      |
+--------------+  +-----------------+  |  Archive.org    |
                                       |  Met Museum     |
                                       |  OpenVerse      |
                                       |  Wikipedia API  |
                                       |  Wikidata SPARQL|
                                       |  MapTiler       |
                                       |  GPlates        |
                                       +-----------------+
```

### 1.3 Flusso dati end-to-end

**Click su evento storico:**
1. Utente clicca un punto sul globo -> `App.tsx` rileva l'evento
2. `InfoPanel` apre con dati statici dal dataset locale (`src/data/chunks/`)
3. Contestualmente: `GET /api/entity-media?title=...` -> 8 sorgenti media in parallelo
4. Tab "Chiedi" -> `POST /api/entity-chat` -> Groq LLM -> risposta narrativa
5. Wikipedia: chiamata browser-side diretta a `{lang}.wikipedia.org/w/api.php`

**Macchina del Tempo:**
1. Utente seleziona un'epoca -> `TimeMachine` cerca il briefing in `epoch-briefings.json`
2. Se non trovato: `POST /api/summarize` -> CF AI -> briefing JSON

**Ricerca:**
1. Utente digita nella `SearchBar` -> risultati locali istantanei
2. Dopo 400ms debounce -> Wikipedia API (browser-side)
3. Click su risultato -> log in `search_logs` Supabase (se autenticato)

---

## 2. Infrastruttura Cloudflare Pages

### 2.1 Progetti

| Ambiente | CF Project Name | Branch Git | URL |
|----------|----------------|-----------|-----|
| Produzione | `viaggiatore-nel-tempo` | `main` | https://viaggiatore-nel-tempo.pages.dev |
| Staging | `test-viaggiatore-nel-tempo` | `staging` | https://test-viaggiatore-nel-tempo.pages.dev/app |

**Dashboard:** https://dash.cloudflare.com -> Workers & Pages -> rispettivo progetto

### 2.2 Variabili d'ambiente (CF Pages Dashboard)

Le variabili si impostano in: Dashboard -> Progetto -> Settings -> Environment variables
Configurare separatamente per **Production** e **Preview**.

> Le variabili `VITE_*` sono iniettate al momento del **build** (GitHub Actions),
> non in runtime. Non servono nel CF Pages dashboard - vanno nei GitHub Secrets.

#### Variabili runtime (Pages Functions - server-side)

| Variabile | Tipo | Descrizione | Come ottenere/rinnovare |
|-----------|------|-------------|------------------------|
| `GROQ_API_KEY` | Secret | API key per Groq LLM | console.groq.com -> API Keys -> Create |
| `ANTHROPIC_API_KEY` | Secret | Claude Haiku (opzionale, fallback) | console.anthropic.com -> API Keys |
| `OPENAI_API_KEY` | Secret | GPT-4o-mini per summarize (opzionale) | platform.openai.com -> API keys |
| `YOUTUBE_API_KEY` | Secret | YouTube Data API v3 | console.cloud.google.com -> Progetto `handy-amp-171511` -> Credentials |
| `EUROPEANA_API_KEY` | Secret | Europeana media | pro.europeana.eu/page/get-api (personal key) |
| `DPLA_API_KEY` | Secret | DPLA media | Registrato a nicola.damato6@gmail.com - recupera dalla email di conferma DPLA o ri-registra: `curl -X POST https://api.dp.la/v2/api_key/{email}` |
| `SMITHSONIAN_API_KEY` | Secret | Smithsonian Open Access | edan.si.edu/openaccess/devs/ -> "Get API Key" - recupera dal CF Pages dashboard attuale |
| `OPENVERSE_API_KEY` | Secret | OpenVerse CC (opzionale) | api.openverse.org -> registrazione opzionale |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | Variabile | Le CF Functions verificano i token utente con Supabase (`/api/refresh`) e misurano il consumo AI | Facoltative: se assenti si usano `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`, gia' presenti (stesso progetto del sito dell'ambiente) |
| `SUPABASE_SERVICE_ROLE_KEY` | Secret | Cancellazione account (`/api/auth/delete-account`, Admin API di Supabase) | Supabase -> Settings -> API -> service_role, formato JWT `eyJhbGci...` (non la `sb_secret_...`). **Solo lato server, mai nel codice o nel client.** Su ogni progetto Pages (produzione e staging) con la chiave del SUO progetto Supabase |
| ~~`JWT_SECRET`~~ | (eliminata, C2) | Serviva al vecchio login con utenti in KV, rimosso il 27/12/2026 | Se esiste ancora nel pannello Cloudflare (produzione e staging) si puo' cancellare |
| `AI_MODEL` | Variabile | Seleziona backend AI | Vedi sezione 5.3 - lascia vuoto per default |
| `RL_ENTITY_CHAT` | Variabile | Soglia rate limit `/api/entity-chat` (req/min per IP) | Default: `20`. Alzare a `60` dopo upgrade Groq paid |
| `RL_SUMMARIZE` | Variabile | Soglia rate limit `/api/summarize` (req/min per IP) | Default: `10`. Alzare se si aumenta il tier AI |
| `RL_ENTITY_MEDIA` | Variabile | Soglia rate limit `/api/entity-media` (req/min per IP) | Default: `30` |
| `MEDIA_CACHE_TTL` | Variabile | Durata in secondi della cache di `/api/entity-media` (A1) | Default: `86400` (24 h). `0` = cache spenta. Se manca YouTube nella risposta la durata e' al massimo 3600 |
| `RL_EVENTS` | Variabile | Soglia rate limit `/api/events` (req/min per IP) | Default: `60` |
| `AI_CHAT_MONTHLY_LIMIT` | Variabile | Quota mensile di domande chat **per utente** (C6) | Default: `0` = nessun limite, solo misurazione. Mettere es. `5` per il piano free al lancio commerciale. Gli admin non sono mai bloccati |
| `GROQ_MODEL` | Variabile | Modello Groq da provare per primo (G2), senza modificare il codice | Opzionale. Default: primo del registro (`functions/api/_models.ts`) |
| `AI_MODEL_QUARANTINE_HOURS` | Variabile | Durata della quarantena di un modello ritirato (G2) | Default: `6` ore |
| `AI_FALLBACK_TIMEOUT_MS` | Variabile | Tempo massimo totale del fallback Workers AI prima di arrendersi (P15) | Default: `30000` |
| `AI_HEALTH_SECRET` | Segreto | Abilita `/api/ai-health` fuori da staging (header `X-Health-Secret`) | Se non impostato l'endpoint risponde 404. Su staging non serve (basta il Basic Auth) |
| `AI_FALLBACK_MODEL` | Variabile | Modello Workers AI preferito per il fallback quando Groq e' saturo o in errore (P14) | Opzionale. Default: lista interna `@cf/openai/gpt-oss-120b`, poi `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, poi `@cf/mistralai/mistral-small-3.1-24b-instruct` (primo che risponde). Verificare i modelli nel catalogo Workers AI: molti vengono ritirati |
| `GROQ_BUDGET` | Variabile | Interruttore del budget globale dei token Groq (G1) | Default: attivo. Mettere `0` per spegnerlo (la chat torna a chiamare Groq direttamente) |
| `GROQ_TPM` | Variabile | Capacita' iniziale del budget Groq in token/minuto (G1) | Default: `8000` (piano free di `openai/gpt-oss-120b`). Dopo la prima risposta il valore viene appreso dagli header di Groq, quindi dopo il passaggio al piano a pagamento non serve cambiarlo |
| `GROQ_MAX_QUEUE_MS` | Variabile | Attesa massima in coda prima di passare al fallback o rispondere 429 (G1) | Default: `4000` (ms). `0` = nessuna coda |
| `SUPABASE_URL` | Variabile | URL del progetto Supabase dell'ambiente, letto dalle Functions per il metering (C6) | Stesso valore di `VITE_SUPABASE_URL`. Se manca si usa `VITE_SUPABASE_URL` come ripiego |
| `SUPABASE_ANON_KEY` | Variabile | Anon key Supabase dell'ambiente, per il metering (C6) | Stesso valore di `VITE_SUPABASE_ANON_KEY`. Chiave pubblica, non e' un segreto. Ripiego: `VITE_SUPABASE_ANON_KEY` |

#### Binding KV (non e' una variabile stringa)

| Binding | Descrizione | Configurazione |
|---------|-------------|---------------|
| `VIAGGIATORE_KV` | Cache eventi Wikidata | Dashboard -> Progetto -> Settings -> Functions -> KV namespace bindings. Variable name: `VIAGGIATORE_KV` |

**Creazione namespace KV:**
1. Dashboard -> Workers & Pages -> KV -> Create namespace: `viaggiatore-nel-tempo-kv`
2. Dashboard -> Progetto -> Settings -> Functions -> KV namespace bindings
3. Variable name: `VIAGGIATORE_KV` -> KV namespace: selezionare il namespace creato
4. Ripetere per staging con un namespace separato (staging: `VIAGGIATORE_STAGING_KV`, binding nel progetto `test-viaggiatore-nel-tempo`, ambiente **Production** perche' il branch di produzione di quel progetto e' `staging`)

#### Binding Durable Object (rate limiting)

| Binding | Descrizione | Configurazione |
|---------|-------------|---------------|
| `RATE_LIMITER` | Contatori del rate limiting (1 DO per IP+endpoint) | Dashboard -> Progetto -> Settings -> Bindings -> Add -> Durable Object. Variable name: `RATE_LIMITER` |

Il codice del Durable Object sta in `workers/rate-limiter/` e viene pubblicato dai workflow di deploy (step *Deploy rate-limiter Worker*):

| Ambiente | Worker | Namespace DO da selezionare nel binding | Progetto Pages |
|----------|--------|------------------------------------------|----------------|
| staging | `viaggiatore-rate-limiter-staging` | `viaggiatore-rate-limiter-staging_RateLimiter` | `test-viaggiatore-nel-tempo` (ambiente Production) |
| produzione | `viaggiatore-rate-limiter` | `viaggiatore-rate-limiter_RateLimiter` | `viaggiatore-nel-tempo` |

**Procedura (una tantum per ambiente):** 1) lanciare il deploy (il Worker deve esistere prima del binding); 2) aggiungere il binding come sopra; 3) rilanciare il deploy delle Pages, perche' i binding si applicano solo ai deploy successivi.
**Token API:** `CLOUDFLARE_API_TOKEN` (GitHub Secrets) deve avere il permesso *Workers Scripts: Edit* oltre a *Pages: Edit*.

### 2.3 Pages Functions - Endpoint completi

| Metodo | Path | Auth | Rate limit (per IP) | Descrizione | Env vars usate |
|--------|------|------|---------------------|-------------|---------------|
| `POST` | `/api/entity-chat` | No | `RL_ENTITY_CHAT` req/min (def. 20) | Chat AI su entita' storica | `GROQ_API_KEY`, `AI_MODEL`, `AI` (binding), `VIAGGIATORE_KV`, `RL_ENTITY_CHAT` |
| `POST` | `/api/summarize` | No | `RL_SUMMARIZE` req/min (def. 10) | Briefing AI per Macchina del Tempo | `AI` (binding), `ANTHROPIC_API_KEY`, `AI_MODEL`, `VIAGGIATORE_KV`, `RL_SUMMARIZE` |
| `GET` | `/api/entity-media` | No | `RL_ENTITY_MEDIA` req/min (def. 30) | Media aggregati da 8 sorgenti, con **cache** (Cache API di Cloudflare, 24 h; header `X-Cache: HIT/MISS/BYPASS`, vedi §4.1) | `YOUTUBE_API_KEY`, `EUROPEANA_API_KEY`, `DPLA_API_KEY`, `SMITHSONIAN_API_KEY`, `OPENVERSE_API_KEY`, `VIAGGIATORE_KV`, `RL_ENTITY_MEDIA` |
| `GET` | `/api/ai-health` | Staging: Basic Auth. Altrove: header `X-Health-Secret` | - | Stato dei modelli AI del registro (ok / gone / busy / error, tempi, quarantena). Con `?catalog=1`: candidati nuovi dai cataloghi Groq e Workers AI. Con `?probe=groq:<id>` o `?probe=workers-ai:<id>`: prova di qualita' di un solo candidato (JSON valido + risposta corretta in italiano), senza toccare la quarantena | `GROQ_API_KEY`, `AI` (binding), `AI_HEALTH_SECRET`, `RATE_LIMITER` |
| `GET` | `/api/events` | No | `RL_EVENTS` req/min (def. 60) | Eventi da KV cache | `VIAGGIATORE_KV` (binding), `RL_EVENTS` |
| `POST` | `/api/refresh` | Token Supabase di un admin (header `X-Supabase-Token: <access_token>` (oppure `Authorization: Bearer`; su staging usare il primo perche' Authorization e' occupato dalla Basic Auth); verificato con Supabase, ruolo da `profiles`) | - | Aggiorna eventi da Wikidata in KV | `VIAGGIATORE_KV` (binding), `SUPABASE_URL`/`SUPABASE_ANON_KEY` (o `VITE_*`) |
| `POST` | `/api/auth/delete-account` | Token Supabase dell'utente (header `X-Supabase-Token`, o `Authorization: Bearer`) | - | Cancella DEFINITIVAMENTE l'account di chi chiama (GDPR art. 17), vedi §3.3 | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (secret) |
| `GET` | `/tiles/[[path]]` | No | - | Proxy tile DARE (mappe storiche medievali) | - |
| `GET` | `/awmc/[[path]]` | No | - | Proxy tile AWMC (antichita') | - |

**Rate limiting (C1/C1c):** finestra fissa da 60 secondi, contatore **atomico** in un Durable Object (`workers/rate-limiter`), una istanza per coppia IP+endpoint. All'esaurimento della soglia l'API risponde `429` con `Retry-After` pari ai secondi *reali* mancanti alla fine della finestra. Lo storage del DO si auto-cancella dopo ~2 finestre di inattivita'.

- **Fail-open:** se il binding `RATE_LIMITER` manca o il DO non risponde, la richiesta passa e l'errore viene scritto nei log (`[rate-limit] binding RATE_LIMITER non configurato` / `errore Durable Object`). Un guasto del limiter non ferma mai il sito, ma in quel caso il rate limiting e' **spento**: controllare i log dopo ogni deploy.
- **Eventi di abuso:** gli ultimi 100 restano in KV `rl:abuse_events` (TTL 24h, best-effort), visibili dalla CF KV dashboard.
- **Perche' non KV:** il vecchio contatore su KV non era atomico (raffiche parallele superavano la soglia) sotto raffica veloce da browser il Worker lanciava eccezioni non gestite (errore 1101 / HTTP 500 osservato in staging; causa piu' probabile: limite KV di 1 scrittura/s per chiave, non verificata).
- **Limiti piano Free Cloudflare:** i DO ricevono 1 richiesta per ogni chiamata API protetta; il piano Free ne include 100.000/giorno. Oltre, serve il piano Workers Paid (5 USD/mese): fino ad allora il limiter va in fail-open.

### 2.4 Build configuration

```
Build command:  npm run build
Output dir:     dist
Root dir:       /
Node version:   20
```

**Variabili Vite iniettate dal build (GitHub Actions):**

| Variabile | Secret GitHub | Descrizione |
|-----------|--------------|-------------|
| `VITE_SUPABASE_URL` | `VITE_SUPABASE_URL` (prod) | URL progetto Supabase produzione |
| `VITE_SUPABASE_ANON_KEY` | `VITE_SUPABASE_ANON_KEY` (prod) | Anon key Supabase produzione |
| `VITE_MAPTILER_KEY` | `VITE_MAPTILER_KEY` | MapTiler API key |
| `VITE_SENTRY_DSN` | `VITE_SENTRY_DSN` (prod e staging) | DSN del progetto Sentry (A9, §4.15). Se manca, Sentry e' spento (no-op) |
| `VITE_APP_RELEASE` | (automatica: `github.sha`) | Versione del codice, associata agli errori e alle source map |

> Le variabili `VITE_*` vengono hardcodate nel bundle JS al momento del build.
> Per cambiarle e' necessario triggerare un nuovo build (push o `gh workflow run deploy.yml --ref main`).

### 2.5 Intestazioni di sicurezza e CSP (M1)

Il file `public/_headers` (copiato in `dist/` dalla build) fa aggiungere a Cloudflare Pages queste intestazioni a pagina e script del sito. Le risposte delle Functions (`/api/*`) non passano da qui.

| Intestazione | Valore | A cosa serve |
|--------------|--------|--------------|
| `X-Content-Type-Options` | `nosniff` | Il browser non "indovina" il tipo dei file: niente script travestiti da immagini |
| `X-Frame-Options` | `DENY` | Il sito non si apre dentro un frame di un altro sito (clickjacking) |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Ai siti esterni va solo il dominio, non l'indirizzo completo |
| `Permissions-Policy` | camera, geolocalizzazione, pagamenti, USB spenti; microfono solo per il sito | Il microfono serve alla ricerca vocale (`SpeechRecognition`) |
| `Strict-Transport-Security` | `max-age=31536000` | Il browser usa solo HTTPS per un anno |
| `Content-Security-Policy` | vedi sotto | Elenco di dove il sito puo' caricare script, immagini e dati: **il browser blocca il resto** (dalla fase 2) |

**CSP: stato e metodo.** Fase 1 (28/12/2026): stessa regola come `Content-Security-Policy-Report-Only` (non blocca, scrive nella console): su staging, usando globo, schede con foto e media, chat AI e profilo, nessuna violazione. Fase 2 (attuale su staging): l'intestazione e' `Content-Security-Policy`, quindi **il browser blocca** cio' che non e' in elenco; le violazioni compaiono nella console (F12) come "Refused to ... because it violates the following Content Security Policy directive". **Se si aggiunge un servizio esterno** (nuova API, nuova sorgente media, nuovo CDN): aggiungere il dominio alla direttiva giusta in `public/_headers`, provare su staging con F12 aperto, promuovere. **Emergenza** (funzione rotta in produzione dopo un deploy): rimettere `Content-Security-Policy-Report-Only` nel file e ripromuovere, oppure `git revert` del commit.

**Direttive e motivi** (se si aggiunge un servizio esterno, va aggiunto qui):
- `script-src 'self' blob: 'wasm-unsafe-eval' 'unsafe-eval'`: solo script del sito. `'unsafe-eval'` serve perche' `/cesium/Cesium.js` incorpora la libreria Knockout, che usa `new Function` (provato: senza, la console segnala una violazione gia' alla pagina iniziale). Nessuno script inline.
- `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`: CSS del sito e Google Fonts; `'unsafe-inline'` per gli stili in linea di React/Cesium.
- `font-src ... https://fonts.gstatic.com`; `img-src 'self' data: blob: https:`: immagini da qualsiasi sito HTTPS (i media arrivano da molti archivi: Wikimedia, Europeana, Met, Smithsonian, ecc.); `media-src` analoga.
- `connect-src`: il sito stesso, Supabase (`*.supabase.co`), Sentry UE (`*.ingest.de.sentry.io`), Wikipedia e Wikidata, Nominatim, MapTiler (terreno), Esri (immagini satellitari), Wikimedia.
- `worker-src 'self' blob:` (Cesium usa worker), `frame-src 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`.

**Verifica dall'esterno:** `curl -sI https://viaggiatore-nel-tempo.pages.dev/ | grep -iE "content-security|x-frame|x-content|referrer|permissions|strict-transport"`.

---

## 3. Supabase - Auth e Database

### 3.1 Progetti Supabase

| Ambiente | Project ID | URL | Note |
|----------|-----------|-----|------|
| Produzione | Leggi da GitHub Secret `VITE_SUPABASE_URL` | https://{id}.supabase.co | URL estratto dal secret |
| Staging | `jicmmisiptgyumuvzhjn` | https://jicmmisiptgyumuvzhjn.supabase.co | Hardcoded nel workflow |

**Dashboard:** https://supabase.com/dashboard

### 3.2 Schema database

#### Tabella `profiles`

| Colonna | Tipo | Vincoli | Descrizione |
|---------|------|---------|-------------|
| `id` | uuid | PK, FK -> `auth.users.id` | UUID utente Supabase |
| `email` | text | NOT NULL | Email dell'utente |
| `role` | text | DEFAULT 'user' | 'user' o 'admin' |
| `analytics_consent` | boolean | NOT NULL, DEFAULT false | Consenso facoltativo alla registrazione delle ricerche (C5, migrazione 006) |
| `analytics_consent_at` | timestamptz | NULLABLE | Quando e' stato dato (NULL se revocato o mai dato) |

**RLS policies:**
- `profiles_own_rw`: l'utente legge e aggiorna solo la propria riga (`auth.uid() = id`); `profiles_admin_select`: l'admin legge tutte le righe.
- La riga nasce dal trigger `handle_new_user` al signup (il primo utente diventa admin).
- **Permessi (GRANT, migrazioni 005 e 006):** `authenticated` ha SELECT e UPDATE delle **sole colonne `deleted_at`** (soft-delete GDPR), **`analytics_consent`** e **`analytics_consent_at`** (consenso). Nessuno puo' modificare `role` dall'API: il ruolo si cambia solo dal SQL Editor o con la service role.

#### Tabella `search_logs`

| Colonna | Tipo | Vincoli | Descrizione |
|---------|------|---------|-------------|
| `id` | uuid | PK, DEFAULT gen_random_uuid() | ID log |
| `user_id` | uuid | FK -> `auth.users.id` | Utente che ha cercato |
| `query` | text | NOT NULL | Testo della ricerca |
| `result_id` | text | NULLABLE | ID del risultato cliccato |
| `result_type` | text | NOT NULL | 'static', 'wiki', 'epoch' |
| `created_at` | timestamptz | DEFAULT now() | Timestamp |

**RLS policies:**
- INSERT: `user_id = auth.uid()` **e** `has_analytics_consent()` (migrazione 006): il database rifiuta le ricerche di chi non ha dato il consenso
- SELECT: le proprie righe (`search_logs_own_select`) e, per gli admin, tutte (`search_logs_admin_select`)
- DELETE: le proprie righe (`search_logs_own_delete`)

#### Tabella `ai_usage` (C6 — metering consumo AI)

| Colonna | Tipo | Vincoli | Descrizione |
|---------|------|---------|-------------|
| `user_id` | uuid | PK (con `year_month`), FK -> `profiles.id` ON DELETE CASCADE | Utente |
| `year_month` | text | PK | Mese UTC, formato `YYYY-MM` |
| `chat_count` | integer | DEFAULT 0 | Domande scritte dall'utente (soggette a quota) |
| `analysis_count` | integer | DEFAULT 0 | Analisi automatiche all'apertura del pannello (solo misurate) |
| `summarize_count` | integer | DEFAULT 0 | Riservato al briefing Macchina del Tempo (non ancora misurato) |
| `updated_at` | timestamptz | DEFAULT now() | Ultimo aggiornamento |

**RLS policies:** SELECT solo del proprio consumo (`user_id = auth.uid()`) e per gli admin di tutto. Nessuna policy di scrittura: i contatori si modificano **solo** con la funzione `consume_ai_quota(p_kind, p_limit)` (security definer, atomica, serializza le richieste dello stesso utente). `/api/entity-chat` la chiama con il token dell'utente, passato nell'header `X-Supabase-Token`: e' Supabase a verificare il token. Il cancellamento dell'account elimina anche i contatori.

**Migrazione:** `supabase/migrations/003_ai_usage.sql`, idempotente (rieseguibile: ricrea la funzione `consume_ai_quota` con `drop function if exists`; i dati di `ai_usage` non vengono toccati). Va eseguita nel SQL Editor di **ogni** progetto Supabase (staging e produzione) *prima* di impostare `AI_CHAT_MONTHLY_LIMIT` > 0. Senza la migrazione il metering e' semplicemente inattivo (fail-open, log `[ai-usage] errore metering`).

**Consultare il consumo (SQL Editor):**
```sql
select p.email, u.year_month, u.chat_count, u.analysis_count
from ai_usage u join profiles p on p.id = u.user_id
where u.year_month = to_char(now() at time zone 'utc', 'YYYY-MM')
order by u.chat_count desc limit 50;
```

#### Migrazioni e permessi (GRANT) — P17

Le migrazioni stanno in `supabase/migrations/` e si eseguono **a mano, in ordine**, nel SQL Editor di **ogni** progetto Supabase (staging e produzione). Sono tutte idempotenti.

| File | Cosa fa |
|------|---------|
| `001_auth_gdpr.sql` | `profiles`, `access_logs`, RLS, trigger di signup |
| `002_search_logs.sql` | `search_logs` |
| `003_ai_usage.sql` | `ai_usage` e funzione `consume_ai_quota` (C6) |
| `004_health.sql` | funzione `public.health()`: risponde `ok` senza leggere dati; la usano UptimeRobot e il keep-alive |
| `005_grants.sql` | GRANT espliciti con privilegi minimi (tabella sotto) |
| `006_analytics_consent.sql` | Consenso alle ricerche (`profiles.analytics_consent`), policy di INSERT/SELECT/DELETE su `search_logs`, retention 90 giorni con `pg_cron`; **cancella le ricerche raccolte senza consenso** (C5) |

**Perche' i GRANT:** la RLS decide *quali righe*, i GRANT decidono *quali operazioni*; servono entrambi. I progetti Supabase vecchi concedevano tutto in automatico, quelli nuovi no (errore `42501` / HTTP 401-403): per questo staging non scriveva i log. Prima della 005 i permessi dipendevano dall'eta' del progetto e, in produzione, erano piu' larghi del necessario. Ora sono scritti nel codice e uguali ovunque.

| Ruolo | Tabella | Permessi |
|-------|---------|----------|
| `anon` (chiave pubblica) | tutte | **nessuno** (solo `health()`) |
| `authenticated` | `profiles` | SELECT; UPDATE solo `deleted_at`, `analytics_consent`, `analytics_consent_at` |
| `authenticated` | `access_logs`, `search_logs` | SELECT (l'admin legge i totali), INSERT (+ USAGE sulle sequenze); su `search_logs` anche DELETE (le proprie righe, vedi 006) |
| `authenticated` | `ai_usage` | SELECT (si scrive solo con `consume_ai_quota`) |
| `service_role` (chiave segreta, solo server) | tutte | tutti |

**Nuovo progetto Supabase (es. C3b):** eseguire 001, 002, 003, 004, 005, 006 in quest'ordine. Se si aggiunge una tabella, la sua migrazione deve contenere i propri GRANT (un nuovo file, non modificare la 005).

**Consenso alle ricerche e retention (C5, GDPR art. 5-7):** alla registrazione c'e' una casella *facoltativa* (spenta di default); dal profilo l'utente puo' dare o ritirare il consenso e cancellare le proprie ricerche. L'app registra una ricerca solo con consenso e il database lo impone (`has_analytics_consent()` nella policy di INSERT). Le ricerche piu' vecchie di 90 giorni si cancellano ogni domenica alle 03:00 UTC (`cron.schedule('delete-old-search-logs', ...)`, verificare con `select * from cron.job;`; storico: `select * from cron.job_run_details order by start_time desc limit 5;`). Se `create extension pg_cron` fallisce: Supabase -> Database -> Extensions -> abilitare `pg_cron` e rieseguire la 006. Gli utenti gia' registrati partono con consenso **no**.

**Verifica dei permessi (SQL Editor):** atteso `authenticated` con INSERT+SELECT su `access_logs`/`search_logs`, SELECT su `ai_usage`/`profiles`, **nessuna riga per `anon`**.
```sql
select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type) as privilegi
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated')
group by 1, 2 order by 1, 2;

-- Colonne aggiornabili: atteso solo profiles.deleted_at / authenticated
select table_name, column_name, grantee
from information_schema.column_privileges
where table_schema = 'public' and grantee in ('anon', 'authenticated') and privilege_type = 'UPDATE'
order by 1, 2;
```
**Prova dall'esterno** (con la chiave pubblica): `GET <SUPABASE_URL>/rest/v1/rpc/health` -> 200 `"ok"`; `GET <SUPABASE_URL>/rest/v1/profiles?select=id` -> 401 con codice `42501`.

### 3.3 Auth

**Provider abilitati:** Email/password (con conferma email)

**Site URL (obbligatorio, per progetto):** produzione `https://viaggiatore-nel-tempo.pages.dev`, staging `https://test-viaggiatore-nel-tempo.pages.dev`. Se resta il valore predefinito `http://localhost:3000`, il link nella mail di conferma registrazione e in quella di reset password porta a una pagina di errore (P31). Il codice passa `emailRedirectTo`/`redirectTo` dell'indirizzo corrente, ma Supabase lo accetta solo se e' nell'elenco qui sotto.

**Redirect URLs configurate** (Supabase Dashboard -> Auth -> URL Configuration):
```
https://viaggiatore-nel-tempo.pages.dev/**
https://test-viaggiatore-nel-tempo.pages.dev/**
http://localhost:5173/**
```

**JWT Expiry:** 3600 secondi (1 ora) - session refresh automatico via Supabase client

**Un solo sistema di autenticazione (C2, 27/12/2026):** Supabase Auth. Le CF Functions che richiedono un utente (`/api/refresh`, `/api/auth/delete-account`, metering AI) verificano il token chiedendolo a Supabase (`getAuthUser` in `functions/api/_shared.ts`: `/auth/v1/user`, poi il ruolo da `profiles` con lo stesso token; account con `deleted_at` rifiutati). Eliminati i vecchi endpoint `/api/auth/login`, `/register`, `/me` (utenti in KV, token proprio di 30 giorni non revocabile): ora non eseguono piu' nulla (rispondono la pagina statica: 405 in POST, HTML in GET).

**Cancellazione account (C4, GDPR art. 17):** dal profilo, "Elimina account", conferma digitando `ELIMINA`. Il client marca `profiles.deleted_at` (annullato se il passo seguente fallisce) e chiama `POST /api/auth/delete-account`, che verifica il token con Supabase e cancella l'utente con l'Admin API (service role). Cancellazione a cascata (`on delete cascade`): `auth.users` -> `profiles` -> `ai_usage`. I log (`access_logs`, `search_logs`) restano senza legame con la persona (`user_id` diventa NULL, `on delete set null`): l'hash dell'IP e lo user agent non permettono di risalire a lei; il testo delle ricerche si cancella con la retention di C5. Se manca `SUPABASE_SERVICE_ROLE_KEY` l'endpoint risponde 503 e l'utente vede "Errore durante la cancellazione".

### 3.4 Chiavi Supabase - Come recuperarle

**Anon key (pubblica, sicura nel bundle):**
1. Dashboard -> Progetto -> Settings -> API
2. Sezione "Project API keys" -> `anon public`

**Service role key (segreta, solo GitHub Actions):**
1. Dashboard -> Progetto -> Settings -> API
2. Sezione "Project API keys" -> `service_role` (click su "Reveal")
3. Usare la chiave JWT legacy (`eyJhbGci...`), non la `sb_secret_...`

**Come aggiornare le chiavi in GitHub Secrets:**
1. github.com -> Repository -> Settings -> Secrets and variables -> Actions
2. Click sul secret -> Update

### 3.5 Informativa privacy (P30) e registro dei trattamenti

La pagina `/privacy` (IT/EN, `src/pages/PrivacyPage.tsx`) e' l'informativa GDPR art. 13 e **descrive i trattamenti reali**. Il testo va aggiornato (e riletto da un legale) ogni volta che il codice cambia cio' che raccoglie o conserva: nuovo fornitore, nuovo dato, nuova durata.

**Dati del titolare:** `src/data/privacyController.ts` (nome o ragione sociale, indirizzo, email privacy, partita IVA, data di aggiornamento). Oggi sono **segnaposto** (`[DA COMPLETARE: ...]`). Finche' nome, indirizzo o email contengono un segnaposto, la pagina e' **nascosta in produzione** (`/privacy` rimanda alla home) e visibile solo su staging e in locale, con un avviso rosso di bozza; la regola e' `isPrivacyPageVisible()`. Per pubblicarla: compilare i dati, aggiornare `updatedAt`, provare su staging, promuovere. Una volta in produzione la regola vale anche per un futuro dominio proprio (e' trattato come produzione).

**Registro dei trattamenti (sintesi, deve coincidere con la tabella della pagina):**

| Trattamento | Dove | Base giuridica | Conservazione |
|-------------|------|----------------|---------------|
| Account (email, password cifrata, consenso privacy, ruolo) | Supabase `auth.users`, `profiles` | Contratto | Fino alla cancellazione dell'account |
| Registro accessi | `access_logs` (user_id, user agent, data) | Legittimo interesse | **Da definire** (oggi nessuna cancellazione automatica: P33) |
| Ricerche | `search_logs` | Consenso facoltativo | 90 giorni (`pg_cron`) |
| Consumo AI | `ai_usage` | Legittimo interesse | Finche' esiste l'account |
| Domande alla chat AI | Non salvate; inviate a Groq / Anthropic / Cloudflare Workers AI | Esecuzione del servizio | Secondo i fornitori |
| Dati di connessione (IP) | Durable Object (contatori) e KV `rl:abuse_events` (ultimi 100 blocchi) | Legittimo interesse | Contatori temporanei; elenco a rotazione |
| Errori JavaScript | Sentry UE, senza utente ne' IP | Legittimo interesse | 30 giorni |

**Da verificare con un legale prima di pubblicare:** titolare e sede; regione di Supabase (oggi Stati Uniti, migrazione in UE prevista, C3) e basi dei trasferimenti extra-UE; elenco dei fornitori e relativi contratti di trattamento dei dati (DPA); conservazione di `access_logs`; eta' minima (proposta 14 anni); Google Fonts (trasmette l'IP a Google: valutare di ospitare i caratteri in proprio, P33).

---

## 4. API esterne

### 4.1 YouTube Data API v3

| Campo | Valore |
|-------|--------|
| Endpoint | `https://www.googleapis.com/youtube/v3/search` |
| Autenticazione | Query parameter `key={YOUTUBE_API_KEY}` |
| Variabile env | `YOUTUBE_API_KEY` (CF Pages, server-side) |
| Quota gratuita | 10.000 unita'/giorno (1 search = 100 unita' -> ~100 search/giorno) |
| Comportamento a quota esaurita | HTTP 403 `quotaExceeded` -> `fetchYouTube` ritorna `[]` -> graceful degradation |
| Cache (A1, 26/12/2026) | `/api/entity-media` memorizza la risposta per entita'+lingua nella **Cache API di Cloudflare** (non in KV: il KV gratuito ha solo 1.000 scritture/giorno, condivise con gli eventi). Chiave: titolo normalizzato (minuscolo, spazi singoli, max 200 caratteri) + lingua. Durata `MEDIA_CACHE_TTL` (def. 24 h); **1 h** se YouTube e' configurato ma senza risultati (quota esaurita o nessun video); **mai** per risposte senza alcun elemento. Il browser puo' tenere la risposta 5 minuti. La cache e' **per datacenter** (non globale) e si svuota da sola alla scadenza: dopo una modifica alla chiave o alle sorgenti, per vedere subito il risultato nuovo cercare un titolo mai usato o impostare `MEDIA_CACHE_TTL=0` e rifare il deploy. Effetto: le entita' piu' aperte consumano 100 unita' YouTube al giorno per datacenter invece di 100 a ogni apertura. Verifica: ripetere la stessa richiesta e guardare l'header `X-Cache` (prima `MISS`, poi `HIT`). Fail-open: se la cache non risponde si interrogano le sorgenti come prima |
| Dashboard quota | console.cloud.google.com -> Progetto `handy-amp-171511` -> YouTube Data API v3 -> Quotas |
| Come rinnovare la chiave | console.cloud.google.com -> Credentials -> API key -> Regenerate |
| Restrizione chiave (A3a, 26/12/2026) | La chiave ("Chiave API 1", progetto Google Cloud "My Project") e' **limitata alla sola API "YouTube Data API v3"**; "Restrizioni delle applicazioni" = Nessuna. **NON usare la restrizione per HTTP referrer ne' per indirizzo IP**: la chiave e' usata dal server (Pages Function, senza header Referer, con IP Cloudflare variabili) e i video sparirebbero in silenzio (`fetchYouTube` ritorna `[]` se Google risponde 403). La chiave non e' nel bundle JavaScript pubblico (verificato). Dopo ogni modifica alla chiave provare `/api/entity-media?title=<titolo nuovo>&locale=it`: deve contenere elementi con `source: youtube` |

**Parametri usati nella chiamata:**
```
q = {title}
part = snippet
type = video
maxResults = 3
relevanceLanguage = {locale}
```

### 4.2 Europeana API

| Campo | Valore |
|-------|--------|
| Endpoint | `https://api.europeana.eu/record/v2/search.json` |
| Autenticazione | Query parameter `wskey={EUROPEANA_API_KEY}` |
| Variabile env | `EUROPEANA_API_KEY` (CF Pages) |
| Quota | Nessun limite rigido - fair use policy per progetti culturali |
| Costo | Gratuito |
| Registrazione | pro.europeana.eu/page/get-api (Personal key, approvazione automatica) |
| Account | Registrato a nicola.damato6@gmail.com |
| Nota | Europeana aggrega da istituzioni terze - alcune thumbnail possono non caricare se l'istituzione fornitrice e' down. Non e' un bug dell'app. |

### 4.3 DPLA - Digital Public Library of America

> **Correzione 26/12/2026:** la richiesta usava `fields=id,sourceResource,object` e DPLA risponde **400** ("sourceResource is not an allowable value for fields"): la sorgente non ha mai funzionato. Ora non si invia `fields`. I dati hanno quasi sempre diritti `rightsstatements.org` (protetto, non chiaro); si mostrano **solo gli elementi con licenza aperta dichiarata** (CC0, pubblico dominio, CC BY, CC BY-SA), quindi i risultati sono pochi e dipendono dal tema. `dataProvider` e' un oggetto `{ name, @id }`.

| Campo | Valore |
|-------|--------|
| Endpoint | `https://api.dp.la/v2/items` |
| Autenticazione | Query parameter `api_key={DPLA_API_KEY}` |
| Variabile env | `DPLA_API_KEY` (CF Pages) |
| Quota | Non documentata rigidamente - fair use |
| Costo | Gratuito |
| Registrazione | `curl -X POST https://api.dp.la/v2/api_key/{email}` -> chiave inviata via email |
| Account | Registrato a nicola.damato6@gmail.com - controlla la mail per la chiave o ri-registra |

### 4.4 Smithsonian Open Access

| Campo | Valore |
|-------|--------|
| Endpoint | `https://api.si.edu/openaccess/api/v1.0/search` |
| Autenticazione | Query parameter `api_key={SMITHSONIAN_API_KEY}` |
| Variabile env | `SMITHSONIAN_API_KEY` (CF Pages) |
| Chiave attuale | Configurata in CF Pages dashboard - recupera da li' |
| Quota | 1.000 req/ora, 10.000 req/giorno (free) |
| Costo | Gratuito |
| Registrazione | edan.si.edu/openaccess/devs/ -> "Get API Key" |

### 4.5 OpenVerse (Creative Commons)

| Campo | Valore |
|-------|--------|
| Endpoint | `https://api.openverse.org/v1/images/` |
| Autenticazione | Anonimo (rate-limited) o `Authorization: Bearer {OPENVERSE_API_KEY}` |
| Variabile env | `OPENVERSE_API_KEY` (CF Pages, opzionale) |
| Quota anonima | ~5.000 req/giorno |
| User-Agent inviato | `ViaggiatoreNelTempo/1.0` |
| Filtro licenze | `commercial,modification` (solo immagini con licenza commerciale) |
| **Stato 26/12/2026 (P19)** | Dal server Cloudflare le richieste anonime risultano **429 "Request was throttled"** (quota condivisa tra IP Cloudflare, attesa indicata ~17 ore): la sorgente oggi non restituisce nulla. L'API richiede la registrazione e un token **OAuth2** (client id/secret -> token a scadenza breve): il codice attuale invia `OPENVERSE_API_KEY` come Bearer statico e non gestisce il rinnovo. Da fare solo se la sorgente serve davvero |

### 4.6 Wikimedia Commons

| Campo | Valore |
|-------|--------|
| Endpoint | `https://commons.wikimedia.org/w/api.php` |
| Autenticazione | Nessuna chiave richiesta |
| Quota | Nessun limite ufficiale - user-agent corretto richiesto |
| Costo | Gratuito |

### 4.7 Internet Archive

| Campo | Valore |
|-------|--------|
| Endpoint ricerca | `https://archive.org/advancedsearch.php` |
| Endpoint metadati | `https://archive.org/metadata/{id}` |
| Autenticazione | Nessuna chiave richiesta |
| Quota | Nessun limite ufficiale |
| Costo | Gratuito |

### 4.8 Met Museum Collection API

| Campo | Valore |
|-------|--------|
| Endpoint | `https://collectionapi.metmuseum.org/public/collection/v1/search` |
| Autenticazione | Nessuna chiave richiesta |
| Quota | Nessun limite ufficiale |
| Costo | Gratuito |
| Nota | Solo opere in pubblico dominio - sicuro per uso commerciale |
| **Endpoint di ricerca (26/12/2026)** | `/public/collection/v1/search` e' stato **dismesso dal Met il 01/10/2026** (risponde 410): la sorgente non ha restituito risultati per circa tre mesi. Ora si usa `/public/collection/v1.1/search?...&limit=8` (risposta `{ total, objectIDs }`, paginata con offset/limit); il dettaglio dell'oggetto (`/v1/objects/{id}`) e' invariato |
| Licenza | Solo oggetti Open Access (`isPublicDomain !== false`), mostrati come CC0 con credito "The Metropolitan Museum of Art" |

### 4.9 Wikipedia API (browser-side)

| Campo | Valore |
|-------|--------|
| Endpoint IT | `https://it.wikipedia.org/w/api.php` |
| Endpoint EN | `https://en.wikipedia.org/w/api.php` |
| Autenticazione | Nessuna |
| Chiamata da | Browser direttamente (non CF Functions) |
| Uso | Search: `action=query&list=search` - Article: `action=query&prop=extracts|pageimages` |

### 4.10 Wikidata SPARQL

| Campo | Valore |
|-------|--------|
| Endpoint | `https://query.wikidata.org/sparql` |
| Autenticazione | Nessuna |
| User-Agent inviato | `ViaggiatoreNelTempo/1.0 (https://viaggiatore-nel-tempo.pages.dev)` |
| Timeout | 28 secondi |
| Chiamata da | CF Pages Function `/api/refresh` (admin only) |
| Categorie | storia (battaglie Q178561, guerre Q198), geologia (terremoti Q7944, eruzioni Q7581056), scienza (scoperte Q757539, epidemie Q11190) |
| Cache | KV namespace `VIAGGIATORE_KV` -> chiave `events` |

### 4.11 MapTiler (terrain tiles)

| Campo | Valore |
|-------|--------|
| Uso | Tile server per terrain 3D in CesiumJS |
| Variabile env | `VITE_MAPTILER_KEY` (iniettata nel build) |
| GitHub Secret | `VITE_MAPTILER_KEY` |
| Dashboard | cloud.maptiler.com |
| Come rinnovare | cloud.maptiler.com -> Account -> Keys -> Create new key |
| Restrizione (A3b, 26/12/2026) | La chiave e' **visibile nel bundle JavaScript** (build-time, inevitabile per CesiumJS lato browser): e' protetta con **Allowed HTTP origins** (cloud.maptiler.com/account/keys/ -> Edit): `viaggiatore-nel-tempo.pages.dev` e `test-viaggiatore-nel-tempo.pages.dev`, senza protocollo ne' porta. NON usare `*.pages.dev` (aprirebbe a ogni sito pages.dev) ne' `localhost` (non e' sicurezza reale su una chiave di produzione: da `localhost` il terreno 3D non carica, e' voluto). Verificato: 200 da produzione e staging, 403 da siti estranei, senza Origin e da altri pages.dev. E' una barriera contro la copia casuale: uno script che falsifica l'header Origin puo' aggirarla |
| Limiti piano gratuito (verificati 26/12/2026) | 1 chiave, 100.000 richieste API/mese, 5.000 sessioni/mese, 2.000 sessioni 3D/mese; a esaurimento il servizio si ferma fino al mese successivo. Il piano e' "suitable for testing, PoC, prototyping, personal, or non-commercial use" e richiede il logo MapTiler sulla mappa: con utenti paganti serve il piano **Flex (30 USD/mese + IVA)**; da confermare con MapTiler che copra l'uso commerciale |

### 4.12 GPlates Web Service (mappe paleografiche)

| Campo | Valore |
|-------|--------|
| Uso | Deriva dei continenti per ere geologiche (L1 mappa paleografica) |
| Autenticazione | Nessuna |
| Chiamata da | Browser direttamente |
| Costo | Gratuito (servizio accademico) |

### 4.13 DARE / AWMC (mappe storiche antichita')

| Campo | Valore |
|-------|--------|
| DARE | Digital Atlas of the Roman Empire - dh.gu.se |
| AWMC | Ancient World Mapping Center - cawm.lib.uiowa.edu |
| Autenticazione | Nessuna |
| Proxy | CF Pages Functions `/tiles/[[path]]` e `/awmc/[[path]]` (restituiscono 204 se il tile non esiste) |

### 4.14 Licenze e attribuzioni dei media (A7+A8)

Ogni elemento di `/api/entity-media` porta due campi: `attribution` (chi ha fornito o creato il contenuto) e `license` (etichetta breve: `CC0`, `Pubblico dominio`, `CC BY 4.0`, `CC BY-SA 2.5`...). Il pannello Media li mostra nella card (riga con fonte, anno, licenza; sotto il credito) e il piede del pannello rimanda alla pagina d'origine per le condizioni complete. La logica e' in `functions/api/_mediaLicense.ts` (testata); sono ammesse al riuso commerciale solo CC0, pubblico dominio, **CC BY** e **CC BY-SA** (NC, ND e "diritti riservati" no).

| Sorgente | Credito mostrato | Licenza / filtro |
|---|---|---|
| Europeana | `Istituzione via Europeana` (da `dataProvider`) | `reusability=open` nella richiesta + etichetta da `rights` |
| Internet Archive | autore (`creator`) o "Internet Archive" | solo `licenseurl` Creative Commons con licenza aperta; senza licenza dichiarata, NC e ND esclusi (per Colosseo: 9 su 79 risultati hanno una CC, meno ancora le aperte) |
| Wikimedia Commons | autore (da `extmetadata.Artist`, ripulito da HTML) | `LicenseShortName`; il link porta alla **pagina del file su Commons** (autore e licenza completi). Richiede un header `User-Agent`: senza risponde 403 (la sorgente non ha mai funzionato fino al 26/12/2026) |
| OpenVerse | creatore via sito d'origine | etichetta da `license_url`; link alla pagina d'origine (vedi §4.5, P19) |
| Met Museum | The Metropolitan Museum of Art | CC0 (Open Access) |
| Smithsonian | `data_source` (museo) | CC0; scartati i file con "Usage conditions apply" |
| DPLA | `Fornitore via DPLA` | solo licenze aperte dichiarate (vedi §4.3) |
| YouTube | `Canale <nome>` | nessuna licenza mostrata: il video si guarda su YouTube (link), non si riusa |

**Cosa NON e' coperto:** la striscia di immagini Wikipedia nella scheda Media (`fetchWikiImages` in `InfoPanel.tsx`) mostra le foto senza autore e licenza e collega al file grezzo anziche' alla pagina del file (P18 nel piano). **Verifica rapida:** `/api/entity-media?title=Pompei&locale=it` -> ogni elemento ha `attribution`; nessun elemento con licenza NC/ND. **Cache:** la chiave e' versionata (`/v2/`, in `_mediaCache.ts`): dopo modifiche al formato della risposta alzare il numero per non servire voci vecchie.

### 4.15 Sentry - monitoraggio degli errori (A9)

| Campo | Valore |
|-------|--------|
| Cosa fa | Riceve gli errori JavaScript che avvengono nel browser degli utenti (con stack, browser e pagina), cosi' si vedono senza che qualcuno li segnali |
| Codice | `src/lib/sentry.ts` (inizializzazione), `src/lib/monitoring.ts` (protezione dei dati, testata), `src/components/ErrorFallback.tsx` (schermata di errore), `src/main.tsx` |
| Attivazione | **Solo se il build ha `VITE_SENTRY_DSN`.** Senza, e' un no-op. In locale (`localhost`) e' sempre spento |
| Ambienti | Un solo progetto Sentry: `environment` = `production`, `staging` (host che inizia per `test-`) |
| Piano | Developer (gratuito): 5.000 errori/mese, 1 utente, 30 giorni di storico, avvisi via email, regione UE (Germania, `de.sentry.io`: **si sceglie alla creazione dell'organizzazione e non si cambia**). Condizioni verificate il 26/12/2026: uso "per scopi aziendali interni" ammesso, nessuna promessa che resti gratuito, comportamento a quota esaurita non documentato -> **non inserire una carta di credito** |
| Tetto | Al massimo 20 eventi per sessione di pagina (un errore in ciclo non brucia la quota) |

**Protezione dei dati (GDPR, minimizzazione).** Si inviano solo messaggio, stack, browser e pagina. Il SDK v11 raccoglie per default utente, cookie, intestazioni e query degli URL: sono **spenti** in `dataCollection`. In piu' `scrubEvent`/`scrubBreadcrumb` rimuovono utente, cookie, intestazioni, query e hash degli URL, email, token (JWT/Bearer) e chiavi; scartano i breadcrumb di console e delle chiamate di autenticazione; ignorano il rumore (estensioni del browser, `ResizeObserver`, `Script error`). Non si imposta mai l'utente (`setUser`), non c'e' replay ne' tracing. **Azione manuale in Sentry:** Settings -> Projects -> (progetto) -> Security & Privacy -> attivare *Prevent Storing of IP Addresses*. **Prima di commercializzare** citare Sentry (fornitore, regione UE, finalita': sicurezza e correzione dei difetti) nell'informativa privacy.

**Source map (opzionali).** Con `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` e `SENTRY_PROJECT` nei GitHub Secrets, il workflow genera le source map "nascoste", le carica su Sentry (`@sentry/cli`, `https://de.sentry.io`, release = commit) e **le cancella da `dist` prima del deploy**. I due passaggi non bloccano mai il deploy (`continue-on-error` / `if` sul token). Senza source map gli stack sono illeggibili (codice minificato).

**Verificare che funzioni:** aprire il sito, premere F12 -> Console e incollare `setTimeout(() => { throw new Error('Prova Sentry') })`: entro un minuto l'errore compare in Sentry -> Issues con l'ambiente giusto. Se non compare: DSN assente nel build (ridistribuire dopo aver impostato il segreto), blocco da parte di un'estensione/adblock, oppure quota esaurita.

---

## 5. AI - Backend LLM

### 5.1 entity-chat (`POST /api/entity-chat`)

**Routing logica:**

```
AI_MODEL env var:
  "groq"           -> Groq (primary) -> CF AI Workers AI (fallback se AI binding presente)
  "claude-haiku"   -> Anthropic Claude Haiku 5.5
  "cloudflare-ai"  -> CF Workers AI DeepSeek direttamente
  (non impostato)  -> "groq" (default)
```

| Backend | Modello | Max tokens | Endpoint |
|---------|---------|-----------|---------|
| Groq (primary) | `openai/gpt-oss-120b` | 2000 | `https://api.groq.com/openai/v1/chat/completions` |
| Cloudflare Workers AI (fallback) | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | 800 | CF AI binding (interno) |
| Claude Haiku (opzionale) | `claude-haiku-5-5` | 600 | `https://api.anthropic.com/v1/messages` |

**History:** ultimi 6 messaggi (3 turni) per staying nel context limit
**Formato risposta:** JSON `{"answer":"...","suggestions":["Nome1","Nome2"]}`
**Analisi iniziale:** testo libero (prompt con prefisso `ANALISI`)

### 5.2 summarize (`POST /api/summarize`)

**Routing logica:**

```
AI_MODEL env var:
  "cloudflare-ai"  -> CF Workers AI DeepSeek (default se non impostato)
  "claude-haiku"   -> Anthropic Claude Haiku 5.5
  "gpt-4o-mini"   -> OpenAI GPT-4o-mini
```

| Backend | Modello | Max tokens |
|---------|---------|-----------|
| CF Workers AI (default) | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | 1400 |
| Claude Haiku | `claude-haiku-5-5` | 700 |
| GPT-4o-mini | `gpt-4o-mini` | 700 |

**Formato risposta:** JSON `{"dove":"...","top5":["..."],"connessioni":"..."}`

### 5.3 Come cambiare il modello AI

1. CF Pages Dashboard -> Progetto -> Settings -> Environment variables
2. Aggiungere/modificare `AI_MODEL` con il valore desiderato
3. Il cambio e' immediato - non richiede rebuild

**Raccomandazioni:**
- Per costi zero: lascia vuoto (usa CF Workers AI + Groq free tier)
- Per qualita' massima: `claude-haiku` (richiede `ANTHROPIC_API_KEY`, ~$0.001/req)
- Per testing: `cloudflare-ai` (sempre gratis, qualita' inferiore)

### 5.4 Groq - Limiti free tier

| Metrica | Limite |
|---------|--------|
| Requests/minuto | 30 RPM |
| Tokens/minuto | 6.000 TPM |
| Tokens/giorno | 500.000 TPD |

**Dashboard quota:** console.groq.com -> Usage
**Comportamento a quota esaurita:** Groq risponde 429 -> CF AI fallback automatico (se binding configurato) -> altrimenti `502 AI call failed`

**Formato risposta chat (F1):** le domande di approfondimento chiedono a Groq la modalita' JSON (`response_format: json_object`). Se il modello risponde comunque in prosa, `/api/entity-chat` restituisce il testo come risposta (senza suggerimenti) e scrive nei log `[entity-chat] risposta non-JSON dal modello`, invece del vecchio `502 AI returned invalid JSON`. Il 502 resta solo per risposta vuota o chiamata AI fallita. Se Groq rifiuta la richiesta in modalita' JSON con un 400 (JSON generato non valido), la funzione ritenta subito senza JSON mode e scrive `[entity-chat] Groq 400 in JSON mode — retry senza JSON mode` nei log.

**Quota mensile per utente (C6):** ogni chiamata a `/api/entity-chat` viene misurata per utente (vedi `ai_usage`, §3.2). Con `AI_CHAT_MONTHLY_LIMIT` = 0 (default) si misura soltanto. Con un valore > 0: le domande scritte dall'utente sono limitate al mese (admin esclusi) e l'API risponde **429** `{error:"quota_exceeded", used, limit, resetAt}` a quota esaurita, oppure **401** `{error:"auth_required"}` se manca un token valido; l'analisi automatica non e' mai bloccata. Il pannello AI mostra il contatore "X/N chat usate questo mese" (gia' dopo l'analisi automatica, perche' la funzione `consume_ai_quota` restituisce anche `chat_used`) e disattiva l'input a quota esaurita. **Gli admin sono esenti**: il server non li blocca mai (la funzione restituisce `exempt`) e il pannello non mostra loro ne' contatore ne' blocco; il loro consumo viene comunque registrato in `ai_usage`. Per provare la quota serve quindi un utente con `role = 'user'` (nota: ogni deploy di staging reimposta a admin l'utente di test `STAGING_TEST_EMAIL`). Non confondere con i 429 `rate_limit_exceeded` (per IP) e `ai_busy` (Groq saturo), che sono attese brevi. Il metering e' fail-open: errori di Supabase, variabili assenti o migrazione mancante non bloccano la chat.

**Groq saturo (F2):** il piano gratuito di Groq ha un limite di token al minuto per l'intera organizzazione (osservato: 8.000 TPM su `openai/gpt-oss-120b`, circa 4 chat al minuto in totale). Quando Groq risponde 429 e il fallback Workers AI non e' disponibile o fallisce, `/api/entity-chat` risponde **429** con `{error:"ai_busy", retryAfter}` (secondi presi dall'header `Retry-After` o dal testo "try again in Xs" di Groq, limite massimo 120) e il pannello AI mostra "L'assistente e' molto richiesto" con il conto alla rovescia. Nei log: `[entity-chat] Groq saturo — retryAfter Ns`. Frequenza alta = serve il piano Groq a pagamento (C7). Non confondere con `rate_limit_exceeded`, che e' il limite per IP.

**Budget Groq (G1):** Groq limita i token al minuto come un secchio che si riempie in continuo (limite/60 token al secondo: con 8.000 TPM, 133 al secondo). Un contatore globale nel Durable Object (istanza `groq-budget`, stessa classe e stesso binding `RATE_LIMITER`, codice in `workers/rate-limiter/src/bucket.ts`) prenota i token stimati prima di ogni chiamata a Groq: se c'e' budget la richiesta parte subito; se manca poco attende in coda, in ordine, fino a `GROQ_MAX_QUEUE_MS`; se manca troppo non chiama Groq e usa subito il fallback Workers AI (se il binding `AI` esiste) oppure risponde **429** `ai_busy` con l'attesa esatta. Dopo ogni risposta il contatore si corregge con i token realmente usati e con gli header `x-ratelimit-*` di Groq (che possono solo abbassarlo: altri ambienti con la stessa chiave consumano lo stesso budget). **Non aumenta la capacita':** con il piano free restano circa 4 chat al minuto per tutti; serve il piano Groq a pagamento (C7). E' fail-open: se il Durable Object non risponde la chat chiama Groq come prima (log `[groq-budget] errore Durable Object`). Il secchio vive in memoria: se l'istanza viene scaricata riparte pieno, come quello di Groq dopo un minuto. **Registro modelli AI (G2):** gli id dei modelli non sono sparsi nel codice ma in `functions/api/_models.ts`, per ruolo e in ordine di preferenza (Groq, Workers AI, Anthropic, OpenAI). La lista contiene solo modelli **approvati**, cioe' verificati con `/api/ai-health` su staging. A runtime, se un modello risponde "ritirato" (`5028 deprecated`, Groq `model_decommissioned`/404), "inesistente" (`5007`) o "non disponibile nel piano" (`5035`), finisce in **quarantena** per `AI_MODEL_QUARANTINE_HOURS` ore (memoria condivisa nell'istanza `model-health` del Durable Object) e si passa al successivo senza riprovarlo a ogni richiesta. Gli errori passeggeri (429, timeout, 5xx, JSON non valido) **non** causano quarantena. Se tutti i candidati sono in quarantena si riprova comunque l'intera lista. Nei log: `[models] QUARANTENA <id> per N h`. Per cambiare modello **senza toccare il codice**: variabile `GROQ_MODEL` o `AI_FALLBACK_MODEL` (il modello indicato viene provato per primo). Un modello nuovo entra nel registro con una modifica rivista da una persona, dopo averlo provato su staging con `/api/ai-health`. Anche `/api/summarize` usa lo stesso registro (P16).

**Fallback Workers AI (P14):** richiede il binding `AI` (Workers AI) sul progetto Pages. Il vecchio modello `@cf/deepseek-ai/deepseek-v4.1-flash-1017` **non e' disponibile nel piano Free** (errore `5035`), quindi fino al 25/12/2026 il fallback non ha mai funzionato. Ora si prova una lista di modelli in ordine e si passa al successivo se uno e' ritirato (`5028 ... deprecated`), inesistente (`5007`) o risponde vuoto; nei log: `[entity-chat] Workers AI <modello> non utilizzabile: ...` e `fallback Workers AI fallito` se falliscono tutti. **E' lento:** nel piano Free un'analisi completa richiede 11-25 s (Groq: ~3 s) e le domande di approfondimento 5-7 s; il piano Free di Workers AI ha anche una quota giornaliera (10.000 neurons) oltre la quale il fallback non risponde. **Solo su staging** la risposta di `/api/entity-chat` contiene un campo `_groq` con la diagnostica (percorso, ritardo, livello del secchio, header e token letti da Groq, modello del fallback usato o suo errore). Una frequenza alta di quel log indica un cambio di comportamento del modello: valutare `AI_MODEL` o il prompt.

### 5.5 Controllo giornaliero dei modelli AI (G2 fase 2)

Il workflow `.github/workflows/ai-model-watch.yml` (cron ogni giorno alle 06:17 UTC, oppure avvio manuale da Actions con l'opzione `dry_run`) esegue `scripts/ai-model-watch/main.mjs`, che interroga `/api/ai-health` di **produzione** con l'header `X-Health-Secret`:

1. **Modello ritirato o in errore** (`gone`/`error`; `busy` non conta): apre una **Issue** con etichetta `ai-model-watch` (una sola, aggiornata se la situazione cambia, chiusa da sola quando tutto rientra). GitHub invia l'email. Un errore va confermato da una seconda lettura dopo 30 s. Nel frattempo il sito funziona gia': il failover (§5.4) scarta il modello e passa al successivo.
2. **Modelli nuovi:** legge i cataloghi (`?catalog=1`), prova a rotazione fino a 3 candidati per fornitore al giorno (`?probe=`) e, se uno risponde con JSON valido e dice "Roma" in meno di 15 s, apre una **Pull Request verso `staging`** (branch `ai-model-watch/<fornitore>-<id>`) che lo **aggiunge in coda** al registro. Al massimo una proposta per giro, al massimo 2 aperte insieme. Una PR chiusa senza merge non viene riproposta (la memoria e' la PR chiusa stessa, anche se il branch viene cancellato).
3. **Mai in automatico:** niente deploy, niente modifiche a `main`, niente riordino del registro. Il Merge porta il modello solo su staging; la promozione in produzione segue la pipeline normale con approvazione esplicita.

**Cosa fare quando arriva l'Issue (modello ritirato):** modificare `functions/api/_models.ts` (togliere l'id ritirato, eventualmente aggiungerne uno verificato), provarlo su staging con `/api/ai-health` (tutti `ok`), poi promuovere.
**Cosa fare quando arriva la Pull Request:** controllare a mano che il modello sia adatto (la prova verifica solo risposta e JSON, non la qualita' sulle domande di storia: i modelli piccoli o specializzati in un'altra lingua possono superarla), fare Merge su staging, controllare `/api/ai-health` e la chat su staging, poi promuovere oppure chiudere la PR.

**Configurazione una tantum:** (a) variabile `AI_HEALTH_SECRET` (testo lungo casuale) in Cloudflare Pages produzione + redeploy; (b) lo stesso valore nel segreto GitHub `AI_HEALTH_SECRET`; (c) Settings -> Actions -> General -> Workflow permissions: spuntare *Allow GitHub Actions to create and approve pull requests* (serve solo per la parte Pull Request); (d) tenere attive le notifiche di Issues e Pull Request del repository. Il cron parte solo dal branch di default (`main`) e GitHub lo sospende dopo 60 giorni senza attivita' nel repository.

**Esito del giro:** nel riepilogo del run (tab Actions -> run -> Summary). Un run **rosso** significa che il controllo non e' riuscito (404 = `AI_HEALTH_SECRET` assente in Cloudflare produzione, 401 = segreti diversi, errore di rete): GitHub notifica anche i run falliti.

---

## 6. GitHub - Repository e CI/CD

### 6.1 Repository

| Campo | Valore |
|-------|--------|
| Branch produzione | `main` |
| Branch staging | `staging` |
| Strategia | `feature/* -> staging -> main` (via workflow promote) |

### 6.2 GitHub Secrets richiesti

Configurabili in: Repository -> Settings -> Secrets and variables -> Actions

| Secret | Usato da | Descrizione | Come ottenere |
|--------|----------|-------------|--------------|
| `CLOUDFLARE_API_TOKEN` | Tutti i workflow | Token API Cloudflare per deploy | dash.cloudflare.com -> My Profile -> API Tokens -> Create Token (template: Edit Cloudflare Pages) |
| `CLOUDFLARE_ACCOUNT_ID` | Tutti i workflow | ID account Cloudflare | dash.cloudflare.com -> Home -> Account ID (a destra) |
| `VITE_MAPTILER_KEY` | deploy.yml, staging-deploy.yml | MapTiler API key | cloud.maptiler.com -> Account -> Keys |
| `VITE_SUPABASE_URL` | deploy.yml (produzione) | URL Supabase produzione | Supabase Dashboard -> Settings -> API -> Project URL |
| `VITE_SUPABASE_ANON_KEY` | deploy.yml (produzione) | Anon key Supabase produzione | Supabase Dashboard -> Settings -> API -> anon public |
| `VITE_SUPABASE_URL_STAGING` | staging-deploy.yml | URL Supabase staging | Supabase Dashboard -> Progetto staging -> Settings -> API |
| `VITE_SUPABASE_ANON_KEY_STAGING` | staging-deploy.yml | Anon key Supabase staging | Supabase Dashboard -> Progetto staging -> Settings -> API |
| `SUPABASE_SERVICE_ROLE_KEY_STAGING` | staging-deploy.yml | Service role key staging | Supabase staging -> Settings -> API -> service_role (JWT `eyJhbGci...`) |
| `STAGING_TEST_EMAIL` | staging-deploy.yml | Email utente admin di test | Definita dall'owner - usata per creare utente admin in staging |
| `STAGING_TEST_PASS` | staging-deploy.yml | Password utente admin di test | Definita dall'owner |
| `STAGING_BASIC_AUTH_USER` | staging-deploy.yml | Username Basic Auth staging | Definita dall'owner |
| `STAGING_BASIC_AUTH_PASS` | staging-deploy.yml | Password Basic Auth staging | Definita dall'owner |
| `VITE_SENTRY_DSN` | deploy.yml, staging-deploy.yml | DSN Sentry (A9). Per costruzione e' visibile nel bundle del sito: non e' un segreto forte | Sentry -> Settings -> Projects -> (progetto) -> Client Keys (DSN) |
| `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | deploy.yml, staging-deploy.yml | **Opzionali:** servono solo a caricare le source map (stack leggibili). `SENTRY_ORG`/`SENTRY_PROJECT` sono gli *slug*; il token e' un *Organization Auth Token* | Sentry -> Settings -> Developer Settings -> Organization Tokens |
| `AI_HEALTH_SECRET` | ai-model-watch.yml | Segreto per leggere `/api/ai-health` di produzione. **Stesso valore** della variabile Cloudflare Pages produzione omonima | Generare un testo casuale lungo (es. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) e inserirlo in entrambi i posti. Mai nel repository |

### 6.3 Workflow CI/CD

#### `staging-deploy.yml` - Deploy staging

**Trigger:** push su branch `staging` o `workflow_dispatch`

**Step:**
1. Checkout -> Node 20 -> `npm ci`
2. TypeScript check (`tsc --noEmit`)
3. Validazione secret Supabase staging
4. `npm run build` (con variabili VITE staging)
5. Copia Cesium static assets in `dist/cesium/`
6. Verifica bundle contiene URL Supabase staging corretto
7. Setup utente admin di test in Supabase staging (via Service Role API)
8. Deploy su CF Pages `test-viaggiatore-nel-tempo` (branch `staging`)
9. Smoke test: HTTP check su `test-viaggiatore-nel-tempo.pages.dev/app`
10. Smoke test AI: `POST /api/entity-chat` su staging (verifica risposta > 100 chars)

#### `promote-to-prod.yml` - Promozione in produzione

**Trigger:** `workflow_dispatch` manuale con `confirm=yes`

**Step:**
1. Valida conferma (`confirm == "yes"`)
2. Checkout `main`
3. Crea tag backup: `prod-backup-YYYYMMDD-HHmmss`
4. Merge `staging` -> `main` (no-ff)
5. Push `main`
6. Dispatch `deploy.yml` su `main`

**Come eseguire:**

```bash
gh workflow run promote-to-prod.yml --ref staging --field confirm=yes
```

#### `deploy.yml` - Deploy produzione

**Trigger:** push su `main` o `workflow_dispatch`

**Step:**
1. Checkout -> Node 20 -> `npm ci`
2. `npm run build` (con variabili VITE produzione)
3. Copia Cesium static assets
4. Deploy su CF Pages `viaggiatore-nel-tempo`
5. Smoke test AI: `POST /api/entity-chat` su produzione

#### `supabase-keepalive.yml` - Rete di sicurezza Supabase

**Trigger:** cron giornaliero (05:43 UTC) o `workflow_dispatch`. Chiama `/rest/v1/rpc/health` (funzione `health()`, migrazione 004: risponde `ok` senza leggere dati) su entrambi i progetti Supabase con la sola chiave pubblica (segreti gia' presenti: `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` e le versioni `_STAGING`). Serve a evitare la **pausa dei progetti gratuiti dopo 7 giorni di inattivita'** anche se il monitor esterno non funzionasse. Run rosso = lettura fallita: controllare lo stato dei progetti su supabase.com (se in pausa: *Restore project*). Il controllo considera il progetto vivo solo con HTTP 200 (richiede la migrazione 004 su quel progetto). Qualsiasi altra risposta (chiave sbagliata, host irraggiungibile, progetto in pausa) fa fallire il run.

#### `ai-model-watch.yml` - Controllo modelli AI

**Trigger:** cron giornaliero (06:17 UTC) o `workflow_dispatch` con `dry_run` (default: si, non scrive nulla). Permessi: `contents`, `issues`, `pull-requests` in scrittura. Dettagli e procedura: §5.5. Segreto richiesto: `AI_HEALTH_SECRET`.

**Prima prova:** `gh workflow run ai-model-watch.yml --ref main --field dry_run=true`, poi leggere il riepilogo del run.

---

## 7. Runbook operativo

### 7.1 Deploy normale (feature -> staging -> produzione)

```bash
# 1. Passo 0 - verifica allineamento ambienti
git fetch origin
git log --oneline staging..main    # deve essere vuoto
git log --oneline main..staging    # commit in attesa di promozione

# 2. Crea feature branch
git checkout staging
git pull origin staging
git checkout -b feature/nome-descrittivo

# 3. Sviluppa e fai build locale
npm run build  # verifica che TypeScript compili

# 4. Merge e push su staging
git checkout staging
git merge feature/nome-descrittivo --ff-only
git push origin staging
# GitHub Actions staging-deploy.yml si avvia automaticamente

# 5. Verifica su staging: test-viaggiatore-nel-tempo.pages.dev/app

# 6. Promuovi in produzione (solo con approvazione esplicita)
gh workflow run promote-to-prod.yml --ref staging --field confirm=yes
```

### 7.2 Rollback produzione (non distruttivo, A4)

Il rollback **non riscrive la storia di git e non usa il push forzato**: il workflow `rollback-prod.yml` crea un **nuovo commit** su `main` che riporta il contenuto allo stato di un tag di backup (`prod-backup-*`, creato a ogni promozione) e avvia il deploy di produzione.

```bash
# 1. Elenca i backup disponibili (il piu' recente in alto)
git fetch --tags && git tag -l "prod-backup-*" | sort -r | head -5

# 2. PROVA (non modifica nulla): mostra i commit e i file che verrebbero annullati
gh workflow run rollback-prod.yml --ref main --field target=prod-backup-AAAAMMGG-HHMMSS --field confirm=no

# 3. Esegui (richiede conferma esplicita del proprietario)
gh workflow run rollback-prod.yml --ref main --field target=prod-backup-AAAAMMGG-HHMMSS --field confirm=yes
```

Cosa fa con `confirm=yes`: crea il tag `prod-pre-rollback-AAAAMMGG-HHMMSS` (lo stato di `main` prima del rollback, per poter tornare avanti), porta il codice di `main` a quello del tag con un commit "revert: rollback produzione allo stato di ..." (la cartella `.github` con i workflow resta com'e': il rollback non cancella se stesso ne' riporta indietro il deploy), fa un push normale e lancia `deploy.yml`. Se il codice di `main` (escluso `.github`) e' gia' uguale al tag, non fa nulla.

**Dopo il rollback (importante):**
1. **Riallinea staging**: `git fetch origin && git checkout staging && git merge origin/main && git push origin staging`. Se staging non ha commit nuovi rispetto all'ultima promozione, e' un fast-forward; staging torna allo stato annullato.
2. Il commit di rollback e' un normale commit: per **rimettere le modifiche annullate** (dopo averle corrette) su staging si usa `git revert <sha-del-commit-di-rollback>` e poi si correggono; senza questo passo, una nuova promozione non le riporterebbe (git le considera gia' incluse).
3. Verifica il sito (§7.5) e annota l'incidente nel registro del piano.

**Limiti:** le migrazioni del database NON vengono annullate (sono additive e il codice precedente le tollera: colonne e funzioni in piu' non danno errore). Se un rollback richiede di annullare anche una migrazione, va fatto a mano nel SQL Editor, con una migrazione di annullamento scritta apposta. Il rollback non ripristina variabili e segreti di Cloudflare.

**Metodo storico (sconsigliato):** `git reset --hard <tag> && git push --force origin main` riscrive la storia di `main` e rende la cronologia inaffidabile; usare solo se il workflow non e' disponibile e con conferma esplicita.

### 7.3 Rotazione chiavi API

**Procedura generale:**
1. Genera la nuova chiave nel dashboard del provider
2. Aggiorna la variabile in CF Pages Dashboard (Prod + Staging)
3. Il cambio e' immediato - nessun rebuild necessario
4. Revoca la vecchia chiave nel dashboard del provider
5. Verifica con smoke test:

```bash
curl -X POST https://viaggiatore-nel-tempo.pages.dev/api/entity-chat \
  -H "Content-Type: application/json" \
  -d '{"entity":{"title":"Test","description":"","year":0,"category":"storia"},"question":"ANALISI","history":[],"locale":"it"}'
```

**Per variabili VITE (Supabase, MapTiler):**
1. Aggiorna il GitHub Secret corrispondente
2. Triggerai un rebuild:

```bash
gh workflow run deploy.yml --ref main
```

### 7.4 Aggiornamento dataset eventi (Wikidata refresh)

Il dataset statico (`src/data/chunks/*.json`) e' separato dal dataset Wikidata in KV.

**Wikidata refresh (admin API):**
```bash
# Richiede il token di sessione Supabase (access_token) di un admin, valido 1 ora: si ottiene dalla sessione dell'app
curl -X POST https://viaggiatore-nel-tempo.pages.dev/api/refresh \
  -H "X-Supabase-Token: {ACCESS_TOKEN_ADMIN}" \
  -H "Content-Type: application/json"
# Risposta attesa: {"message":"Refresh avviato - i nuovi eventi appariranno entro 30 secondi"}
```

**Aggiornamento dataset statico** (eventi in `src/data/chunks/`):
1. Modifica i file JSON in `src/data/chunks/era-*.json`
2. Push su feature branch -> staging -> produzione via procedura normale

### 7.5 Monitoraggio

**Cosa monitorare regolarmente:**

| Cosa | Dove | Frequenza | Alert |
|------|------|-----------|-------|
| Quota YouTube | console.cloud.google.com -> YouTube API -> Quotas | Settimanale | >80% = rischio 403 |
| Quota Groq | console.groq.com -> Usage | Settimanale | >400k tokens/giorno |
| Errori CF Pages | dash.cloudflare.com -> Workers & Pages -> Functions | Dopo ogni deploy | Error rate >1% |
| Build GitHub Actions | github.com -> Repository -> Actions | Dopo ogni push | Build fallito |
| Uptime Supabase | status.supabase.com | Passivo | Incidents |
| Sito, API e database in tempo reale | UptimeRobot (uptimerobot.com, piano gratuito, account di Nicola): 3 monitor HTTP(s) ogni 5 min su `https://viaggiatore-nel-tempo.pages.dev`, `/api/events` e una lettura del database Supabase (`/rest/v1/rpc/health?apikey=<chiave pubblica>`) | Continuo | Email al primo Down; guardare la dashboard dopo ogni deploy |
| Errori JavaScript degli utenti | Sentry (regione UE, progetto "viaggiatore", piano gratuito: 5.000 errori/mese, 30 giorni): `https://de.sentry.io` -> Issues, filtro `environment:production` | Dopo ogni deploy e settimanale | Email di Sentry per ogni nuovo errore (regola di default) |
| Pausa dei progetti Supabase gratuiti | Workflow `supabase-keepalive.yml` (GitHub Actions, ogni giorno 05:43 UTC, produzione e staging) | Automatico | Run rosso = email di GitHub (progetto in pausa, chiave cambiata o Supabase giu') |

**Smoke test manuale produzione:**

```bash
# Verifica API chat
curl -s -X POST https://viaggiatore-nel-tempo.pages.dev/api/entity-chat \
  -H "Content-Type: application/json" \
  -d '{"entity":{"title":"Leonardo da Vinci","description":"Artista","year":1452,"category":"arte"},"question":"ANALISI","history":[],"locale":"it"}'

# Verifica media
curl -s "https://viaggiatore-nel-tempo.pages.dev/api/entity-media?title=Colosseo&locale=it"
```

---

## 8. Troubleshooting

### 8.1 Sintomi comuni -> causa -> soluzione

| Sintomo | Causa probabile | Soluzione |
|---------|----------------|-----------|
| Chat AI risponde "AI call failed" | `GROQ_API_KEY` mancante o quota esaurita | Verifica chiave in CF Pages -> vedi sezione 5.4 |
| Chat AI usa CF AI invece di Groq | `GROQ_API_KEY` non impostata, CF AI binding attivo | Imposta `GROQ_API_KEY` in CF Pages dashboard |
| Nessun media in InfoPanel | Tutte le API falliscono o `YOUTUBE_API_KEY` mancante | Controlla CF Functions logs in Cloudflare dashboard |
| Errore 503 su /api/events | KV binding `VIAGGIATORE_KV` non configurato | Aggiungi binding KV in CF Pages -> Functions settings |
| Il contatore `ai_usage` non cresce / log `[ai-usage] errore metering` | Migrazione 003 non eseguita su quel progetto Supabase, oppure `SUPABASE_URL`/`SUPABASE_ANON_KEY` mancanti nell'ambiente | Eseguire `003_ai_usage.sql` nel SQL Editor; verificare le variabili in CF Pages |
| Tutti gli utenti ricevono 401 `auth_required` dalla chat | `AI_CHAT_MONTHLY_LIMIT` > 0 ma il token non arriva o e' scaduto | Verificare che il client invii `X-Supabase-Token`; come misura urgente rimettere `AI_CHAT_MONTHLY_LIMIT` a 0 e ridistribuire. Dal 26/12 (P13) un 401/403 di Supabase causato dalla **configurazione** (es. `SUPABASE_ANON_KEY` sbagliata: "Invalid API key", o permesso mancante alla funzione con un utente loggato) **non** blocca piu' la chat: il metering va in fail-open e nei log compare `[ai-usage] errore metering — fail-open: Supabase RPC HTTP 401/403 ...`. Solo i problemi del token dell'utente (JWT scaduto/non valido, `PGRST301`/`PGRST303`, `bad_jwt`) o un token privo del ruolo `authenticated` (chiave pubblica usata come token) restituiscono `auth_required` |
| La chat risponde lentamente (alcuni secondi in piu') con molti utenti | Coda del budget Groq (G1): le richieste attendono il loro turno | Normale sotto carico; ridurre `GROQ_MAX_QUEUE_MS` per rispondere subito 429/fallback, oppure passare al piano Groq a pagamento. Per escludere il budget: `GROQ_BUDGET=0` |
| Il rate limit non scatta mai (nessun 429) | Binding `RATE_LIMITER` mancante o Worker non pubblicato | Log: cercare `RATE_LIMITER non configurato`; verificare step *Deploy rate-limiter Worker* e il binding (§2.2) |
| Step *Deploy rate-limiter Worker* fallisce con errore di autorizzazione | Il token API non ha *Workers Scripts: Edit* | Dashboard -> My Profile -> API Tokens -> aggiungere il permesso; aggiornare il secret `CLOUDFLARE_API_TOKEN` |
| Staging: il refresh Wikidata dall'admin richiede di nuovo Basic Auth | Su staging l'header `Authorization: Bearer` dell'admin sostituisce le credenziali Basic e il middleware risponde 401 | Limite noto di staging, non presente in produzione |
| Run rosso di *Controllo modelli AI*: `/api/ai-health risponde 404` | `AI_HEALTH_SECRET` non impostata in Cloudflare Pages produzione, oppure impostata ma senza un deploy successivo | Impostare la variabile e rilanciare un deploy di produzione (le variabili valgono solo per i deploy successivi) |
| Run rosso di *Controllo modelli AI*: `risponde 401` | Il segreto GitHub e quello Cloudflare sono diversi | Reimpostare lo stesso valore nei due posti |
| Run rosso: `creazione della Pull Request non riuscita` | Le Actions non hanno il permesso di creare Pull Request | Settings -> Actions -> General -> spuntare *Allow GitHub Actions to create and approve pull requests*; poi rilanciare il run (il branch gia' pubblicato viene riscritto) |
| Arriva una Issue `ai-model-watch` ma il sito funziona | Normale: il failover ha gia' escluso il modello ritirato | Seguire la procedura in §5.5 |
| Gli errori non compaiono in Sentry | `VITE_SENTRY_DSN` assente nel build (le variabili VITE valgono solo dal deploy successivo), estensione/adblock sul browser di prova, sessione oltre i 20 eventi, quota mensile esaurita | Verificare il secret e ridistribuire; provare da finestra anonima senza estensioni (§4.15) |
| Login non funziona | URL Supabase o Anon key errate nel bundle | Rebuild con secrets corretti: `gh workflow run deploy.yml --ref main` |
| Build GitHub fallisce con "VITE_SUPABASE_URL_STAGING non configurato" | Secret mancante | Aggiungilo in Repository -> Settings -> Secrets |
| Staging non si aggiorna | Branch `staging` non allineato o wrangler non ha permessi | Verifica `CLOUDFLARE_API_TOKEN` scope -> deve includere Pages:Edit |
| `git merge --ff-only` fallisce | staging e' dietro main | `git checkout staging && git merge main --ff-only && git push origin staging` |

### 8.2 Come diagnosticare un'API esterna down

```bash
# YouTube (sostituisci {KEY} con il valore dalla CF Pages dashboard)
curl -s "https://www.googleapis.com/youtube/v3/search?q=test&part=snippet&type=video&maxResults=1&key={KEY}"

# Europeana
curl -s "https://api.europeana.eu/record/v2/search.json?query=rome&wskey={KEY}&rows=1"

# DPLA
curl -s "https://api.dp.la/v2/items?q=rome&api_key={KEY}&page_size=1"

# Smithsonian
curl -s "https://api.si.edu/openaccess/api/v1.0/search?q=rome&api_key={KEY}&rows=1"

# Groq
curl -s -X POST https://api.groq.com/openai/v1/chat/completions \
  -H "Authorization: Bearer {KEY}" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-oss-120b","messages":[{"role":"user","content":"Hi"}],"max_tokens":10}'
```

### 8.3 Supabase - Query di diagnostica

Eseguire da Supabase Dashboard -> Table Editor o SQL Editor:

```sql
-- Ultimi 20 accessi
SELECT email, created_at FROM auth.users ORDER BY created_at DESC LIMIT 20;

-- Utenti admin
SELECT p.email, p.role FROM profiles p WHERE p.role = 'admin';

-- Ricerche piu' frequenti (ultimi 30 giorni)
SELECT query, COUNT(*) as n, result_type
FROM search_logs
WHERE created_at > now() - interval '30 days'
GROUP BY query, result_type
ORDER BY n DESC
LIMIT 20;

-- Verifica RLS attiva
SELECT tablename, rowsecurity FROM pg_tables
WHERE schemaname = 'public';
```

### 8.4 Come aggiungere un utente admin

```sql
-- Via Supabase Dashboard -> SQL Editor
UPDATE profiles SET role = 'admin' WHERE email = 'email@esempio.com';

-- Verifica
SELECT email, role FROM profiles WHERE email = 'email@esempio.com';
```

---

## 9. Checklist pre-commercializzazione

Eseguire questa checklist prima del lancio pubblico a pagamento:

### Sicurezza
- [ ] Restringere YouTube API key a HTTP referrer `viaggiatore-nel-tempo.pages.dev/*` (attualmente non ristretta)
- [ ] Verificare che `JWT_SECRET` sia stata cancellata dal pannello Cloudflare (produzione e staging): dopo C2 non serve piu'
- [ ] Verificare RLS attiva su tutte le tabelle Supabase (sezione 8.3 query diagnostica)
- [ ] Assicurarsi che nessuna chiave API sia hardcodata nel codice
- [ ] Ruotare `GROQ_API_KEY` se condivisa durante sviluppo

### Performance
- [ ] Implementare caching CF KV per YouTube (chiave `yt:{title}:{locale}`, TTL 24h) - riduce quota
- [ ] Verificare che `epoch-briefings.json` sia aggiornato per tutte le 52 epoche
- [ ] Testare tempi di risposta `/api/entity-chat` < 5s, `/api/entity-media` < 8s

### Quota e scaling
- [ ] Richiedere quota aggiuntiva YouTube se traffico > 3.000 visite/giorno
- [ ] Impostare alert su quota YouTube a 80%
- [ ] Valutare upgrade Groq se traffic > 100 richieste/giorno di chat AI

### Legale
- [ ] Privacy Policy aggiornata con elenco API esterne e dati raccolti (`search_logs`)
- [ ] Cookie banner (se tracciamento aggiunto)
- [ ] Termini di servizio con diritto di recesso 14 giorni (obbligo UE)
- [ ] Verifica licenze immagini: Met (pubblico dominio), Archive (mixed), OpenVerse (CC commercial)

### Monitoring
- [ ] Configurare alert CF Pages su error rate > 1%
- [ ] Monitorare Groq Usage settimanalmente
- [ ] Verificare uptime Supabase su status.supabase.com
- [ ] Sentry: attivare *Prevent Storing of IP Addresses*, controllare la quota (5.000 errori/mese) e citare Sentry nell'informativa privacy

---

_Ultima modifica: Novembre 2026 - Nicola D'Amato con Claude Sonnet 4.6_
_v1.1: Aggiunto rate limiting C1 (§2.3 — sliding window KV per tutti gli endpoint AI)_
_v1.2: Rate limiting C1c — contatore spostato da KV a Durable Object atomico (§2.2 binding `RATE_LIMITER`, §2.3, troubleshooting)_
_v1.3: Chat AI F1 — modalita' JSON Groq + fallback in prosa al posto del 502 (§AI backend)_
_v1.4: Chat AI F1b — retry senza JSON mode su Groq 400_
_v1.5: Chat AI F2 — 429 ai_busy con conto alla rovescia quando Groq e' saturo_
_v1.6: C6 metering consumo AI per utente — tabella `ai_usage` (§3.2), variabili `AI_CHAT_MONTHLY_LIMIT`/`SUPABASE_URL`/`SUPABASE_ANON_KEY` (§2.2), quota nel pannello AI_
_v1.7: C6 — contatore chat visibile anche dopo l'analisi automatica (`chat_used` nella funzione SQL)_
_v1.8: C6 — admin esenti dalla quota e senza badge (`exempt` nella funzione SQL)_
_v1.9: G1 — budget globale dei token Groq (`GROQ_BUDGET`, `GROQ_TPM`, `GROQ_MAX_QUEUE_MS`, rotte `/budget/*` del DO)_
_v1.10: P14 — fallback Workers AI corretto: modelli validi nel piano Free, lista di ripiego, `AI_FALLBACK_MODEL`_
_v1.11: G2 fase 1 — registro modelli (`_models.ts`), failover con quarantena, `/api/ai-health`, timeout del fallback (P15), `/api/summarize` sul registro (P16)_
_v1.12: G2 fase 2 — controllo giornaliero (`ai-model-watch.yml`, §5.5): Issue se un modello e' ritirato, Pull Request verso staging per modelli nuovi; `/api/ai-health?catalog=1` e `?probe=`; segreto GitHub `AI_HEALTH_SECRET` (§6.2)_
_v1.27: P30 — pagina `/privacy` (IT/EN) con dati del titolare segnaposto, nascosta in produzione finche' non completati; registro dei trattamenti: §3.5_
_v1.26: A4 — rollback non distruttivo con `rollback-prod.yml` (nuovo commit, nessun push forzato, tag di sicurezza, prova con confirm=no): §7.2_
_v1.25: C5 — consenso facoltativo alle ricerche (`analytics_consent`), policy su `search_logs`, retention 90 giorni (`pg_cron`), migrazione 006: §3.2 (e permessi)_
_v1.24: M1 fase 2 — la CSP e' applicata (non piu' Report-Only) su staging (§2.5)_
_v1.23: M1 fase 1 — `public/_headers` con intestazioni di sicurezza attive e CSP in modalita' Report-Only (§2.5)_
_v1.22: C4 — `/api/auth/delete-account` accetta `X-Supabase-Token`; documentati endpoint, `SUPABASE_SERVICE_ROLE_KEY` e il flusso di cancellazione account (§2.3, §3.3)_
_v1.21: C2 — un solo sistema di login (Supabase): `getAuthUser` verifica il token con Supabase, eliminati `/api/auth/login|register|me` e `JWT_SECRET`: §2.2, §2.3, §3.3, §6, checklist_
_v1.20: P17 — migrazioni 004 (`health()`) e 005 (GRANT espliciti a privilegi minimi; `role` non piu' modificabile dall'API): §3.2, §6.3, §7.5_
_v1.19: A9 — Sentry (errori JavaScript, regione UE, privacy by default, source map opzionali): §4.15, §6.2, §2.4, §7.5, checklist_
_v1.18: A7+A8 — fonte e licenza su ogni media (§4.14); corretti Met (endpoint v1.1), DPLA (400 storico), Wikimedia (User-Agent); OpenVerse 429 (P19)_
_v1.17: A1 — cache di `/api/entity-media` (Cache API, `MEDIA_CACHE_TTL`, header `X-Cache`; §2.2, §2.3, §4.1)_
_v1.16: A3b — chiave MapTiler protetta con Allowed HTTP origins (§4.11), limiti del piano gratuito e nota sull'uso commerciale_
_v1.15: A3a — chiave YouTube limitata alla sola API YouTube Data v3 (§4.1); spiegato perche' referrer/IP non vanno usati con una chiave server-side_
_v1.14: A2 — monitoraggio UptimeRobot (3 monitor, §7.5) e workflow `supabase-keepalive.yml` (§6.3). UptimeRobot: piano gratuito, uso commerciale ammesso dai termini (verificato 25/12/2026), nessuna garanzia che resti gratuito: rivalutare alla commercializzazione_
_v1.13: P13 — il metering distingue i 401/403 dovuti al token utente da quelli di configurazione (fail-open con log); nuova riga in §8.1_
