# Piano di ottimizzazione architetturale — Viaggiatore nel Tempo

> **Origine:** Analisi architetturale condotta in sessione Novembre 2026
> **Finding totali:** 24 (7 critici, 9 alti, 8 medi)
> **Prerequisito:** Completare tutti i critici PRIMA di accettare pagamenti da utenti

Ogni item di questo piano produce due deliverable:
1. Modifica al codice/configurazione (feature branch → staging → produzione)
2. Aggiornamento della sezione corrispondente in `docs/ADMIN_GUIDE.md`

---

## Sprint 1 — Critici (blockers al lancio commerciale)

Stima: 2–3 settimane di sviluppo.
Tutti e 7 devono essere in produzione prima di aprire iscrizioni a pagamento.

---

### C1 — Rate limiting sugli endpoint pubblici

**Rischio senza fix:** Un attaccante o un bot esaurisce le quote YouTube (100 req/giorno) e Groq (30 RPM) in pochi minuti, rendendo il servizio inutilizzabile per tutti gli utenti reali.

**Soluzione:** Sliding window counter in CF KV per IP address.
Ogni CF Function legge un contatore per `{IP}:{endpoint}:{ora}` da KV prima di rispondere.
Se il contatore supera la soglia, risponde 429 con `Retry-After`.

**Soglie da implementare:**
| Endpoint | Limite | Finestra |
|----------|--------|---------|
| `/api/entity-chat` | 20 req | 10 minuti per IP |
| `/api/entity-media` | 30 req | 10 minuti per IP |
| `/api/summarize` | 10 req | 10 minuti per IP |
| `/api/events` | 60 req | 1 minuto per IP |
| `/api/refresh` | 5 req | 1 ora per IP (admin only) |

**File da modificare:**
- `functions/api/_shared.ts` — aggiungere `checkRateLimit(ip, endpoint, env)`
- Tutti i CF Functions — chiamare `checkRateLimit` come primo step
- `docs/ADMIN_GUIDE.md` — §2.3 Endpoint (aggiungere colonna "Rate limit")

**Admin Guide update:** Aggiungere §2.4 "Rate limiting" con soglie e comportamento a limite superato.

---

### C2 — JWT unificato: usare Supabase JWT nelle CF Functions

**Rischio senza fix:** Sistema di autenticazione duale. Il JWT custom (scadenza 30gg, `JWT_SECRET`) non è revocabile: un token admin compromesso resta valido 30 giorni anche dopo il cambio password.

**Soluzione:** Eliminare `JWT_SECRET` e il sistema JWT custom. Le CF Functions verificano il JWT emesso da Supabase Auth usando la `SUPABASE_JWT_SECRET` (disponibile in Supabase Settings → API → JWT Secret).

**Implementazione:**
```typescript
// _shared.ts — sostituire hashPassword/JWT custom con:
async function getAuthUser(request: Request, env: { SUPABASE_JWT_SECRET: string }) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);
  // Verifica JWT Supabase con SUPABASE_JWT_SECRET
  // Il payload contiene user.id e user.role (dal profiles tramite custom claims)
}
```

**Prerequisito:** Configurare custom JWT claims in Supabase per includere il `role` dell'utente nel payload JWT (via Supabase Database Hooks o `auth.users` metadata).

**File da modificare:**
- `functions/api/_shared.ts` — riscrivere `getAuthUser`
- `functions/api/refresh.ts` — aggiornare la chiamata a `getAuthUser`
- CF Pages Dashboard — aggiungere `SUPABASE_JWT_SECRET`, rimuovere `JWT_SECRET`
- GitHub Secrets — aggiungere `SUPABASE_JWT_SECRET`
- `docs/ADMIN_GUIDE.md` — §2.2 (rimuovere JWT_SECRET, aggiungere SUPABASE_JWT_SECRET), §3.3 Auth

---

### C3 — Supabase Pro + migrazione region EU

**Rischio senza fix:**
1. Free tier si mette in pausa dopo 7gg di inattività — auth rotto al primo login
2. Dati personali EU (email, search_logs) fisicamente su AWS us-east-1 — rischio GDPR art. 44

**Soluzione:**
1. Upgrade progetto produzione a Supabase Pro ($25/mese)
2. Creare nuovo progetto in region `eu-central-1` (Frankfurt) — Supabase non permette migrazione di region, serve un nuovo progetto con migration script
3. Migrare schema e dati (non necessario se in early stage con pochi utenti)

**Procedura migrazione:**
```bash
# Export schema dal progetto corrente
supabase db dump --db-url {PROD_DB_URL} > schema.sql

# Creare nuovo progetto su Supabase dashboard (region: eu-central-1)
# Applicare schema al nuovo progetto
psql {NEW_DB_URL} < schema.sql

# Aggiornare GitHub Secrets con nuovi URL/keys del progetto EU
# Rebuild e deploy
```

**File da modificare:**
- GitHub Secrets — `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY_STAGING`
- `docs/ADMIN_GUIDE.md` — §3.1 Progetti Supabase (aggiornare Project ID, URL, region)

---

### C4 — Account deletion (GDPR art. 17)

**Rischio senza fix:** Violazione GDPR art. 17 (diritto all'oblio). Obbligo legale nell'UE, non negoziabile per qualsiasi prodotto commercializzato verso utenti europei.

**Soluzione:** Nuovo endpoint `DELETE /api/user` + UI nel profilo utente.

**Implementazione:**
```typescript
// functions/api/user.ts (nuovo file)
// DELETE /api/user — autenticato con Supabase JWT
export async function onRequestDelete({ request, env }) {
  const user = await getAuthUser(request, env);
  if (!user) return new Response('Unauthorized', { status: 401 });

  // 1. Cancella search_logs
  await supabase.from('search_logs').delete().eq('user_id', user.id);
  // 2. Cancella profilo
  await supabase.from('profiles').delete().eq('id', user.id);
  // 3. Cancella utente Supabase Auth (service role)
  await supabaseAdmin.auth.admin.deleteUser(user.id);

  return new Response(JSON.stringify({ deleted: true }), { status: 200 });
}
```

**UI:** Aggiungere sezione "Account" nell'app con:
- Pulsante "Elimina account" con conferma a due step ("Scrivi DELETE per confermare")
- Messaggio di conferma post-cancellazione con redirect alla home

**File da modificare:**
- `functions/api/user.ts` — nuovo file
- `src/components/` — nuova sezione impostazioni account
- `docs/ADMIN_GUIDE.md` — §2.3 Endpoint (aggiungere DELETE /api/user), §3 Supabase (aggiornare RLS)

---

### C5 — search_logs: opt-in esplicito + retention 90 giorni

**Rischio senza fix:** Raccolta dati comportamentali senza consenso — violazione GDPR art. 5 (finalità esplicita, minimizzazione, limitazione conservazione).

**Implementazione in tre parti:**

**Parte A — Opt-in nella registrazione:**
Aggiungere checkbox nella schermata di signup:
```
[ ] Accetto la raccolta delle mie ricerche per migliorare il servizio (opzionale)
```
Salvare la preferenza in `profiles.analytics_consent boolean DEFAULT false`.
La CF Function `/api/entity-media` e la SearchBar scrivono in `search_logs` SOLO se `analytics_consent = true`.

**Parte B — Retention automatica (cron Supabase):**
```sql
-- Supabase Dashboard → Database → Extensions → pg_cron
SELECT cron.schedule(
  'delete-old-search-logs',
  '0 3 * * 0',  -- ogni domenica alle 3:00
  $$DELETE FROM search_logs WHERE created_at < now() - interval '90 days'$$
);
```

**Parte C — Visibilità per l'utente:**
RLS policy aggiuntiva: `SELECT WHERE auth.uid() = user_id` — l'utente può leggere e cancellare i propri log da una UI "Le mie ricerche" nelle impostazioni account.

**File da modificare:**
- Supabase migrations — `ALTER TABLE profiles ADD COLUMN analytics_consent boolean DEFAULT false`
- `src/components/` — checkbox signup + sezione "Le mie ricerche"
- `src/lib/supabase.ts` — funzione `logSearch` condizionale
- `docs/ADMIN_GUIDE.md` — §3.2 Schema (aggiungere colonna), §3.3 Auth

---

### C6 — Metering consumo AI per utente

**Rischio senza fix:** Impossibile implementare il modello freemium senza sapere quante chat ha fatto ogni utente nel mese corrente.

**Schema da aggiungere in Supabase:**
```sql
CREATE TABLE ai_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  year_month text NOT NULL,         -- formato 'YYYY-MM'
  chat_count integer DEFAULT 0,
  summarize_count integer DEFAULT 0,
  updated_at timestamptz DEFAULT now(),
  UNIQUE(user_id, year_month)
);

-- RLS: utente legge solo il proprio contatore
ALTER TABLE ai_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own_usage" ON ai_usage FOR SELECT USING (auth.uid() = user_id);
```

**Integrazione in CF Functions:**
```typescript
// In entity-chat.ts, prima di chiamare Groq:
const yearMonth = new Date().toISOString().slice(0, 7);
const { data: usage } = await supabase
  .from('ai_usage')
  .upsert({ user_id: userId, year_month: yearMonth })
  .select('chat_count').single();

const FREE_LIMIT = 5; // configurabile
if (user.plan === 'free' && usage.chat_count >= FREE_LIMIT) {
  return new Response(JSON.stringify({
    error: 'quota_exceeded',
    message: 'Hai raggiunto il limite di 5 chat gratuite questo mese',
    upgrade_url: '/upgrade'
  }), { status: 429 });
}

// Incrementa contatore
await supabase.from('ai_usage')
  .upsert({ user_id: userId, year_month: yearMonth, chat_count: (usage.chat_count + 1) });
```

**UI:** Badge "X/5 chat usate questo mese" nel pannello chat per utenti free.

**File da modificare:**
- Supabase migrations — nuova tabella `ai_usage`
- `functions/api/entity-chat.ts` — metering + quota check
- `functions/api/summarize.ts` — metering summarize_count
- `src/components/` — badge uso + prompt upgrade
- `docs/ADMIN_GUIDE.md` — §3.2 Schema (aggiungere tabella ai_usage)

---

### C7 — Groq: passaggio a piano paid prima del lancio

**Rischio senza fix:** Groq free tier vieta l'uso commerciale nei ToS. Sospensione dell'account senza preavviso = chat AI completamente non funzionale per tutti gli utenti.

**Azione:** Nessun codice da modificare — solo configurazione account.

1. Vai su console.groq.com → Billing → Upgrade to paid
2. Aggiungere metodo di pagamento + impostare budget alert a $20/mese
3. Verificare che la stessa `GROQ_API_KEY` funzioni su piano paid (di solito sì, ma verificare)
4. Monitorare Usage → impostare alert a 80% del budget

**Stima costo:** con 100 utenti premium, 10 chat/mese ciascuno, 2000 token/chat = ~2M token/mese = **~$1.18/mese** (molto gestibile).

**Admin Guide update:** §5.4 — aggiornare da "free tier" a "paid" con nuovo limite e stima costo.

---

## Sprint 2 — Alti (entro 1 mese dalla commercializzazione)

---

### A1 — CF KV cache per entity-media

> **Stato 26/12/2026: A1 realizzato con la Cache API invece di KV (IN PRODUZIONE dal 26/12/2026, verificato MISS poi HIT).** Motivo: il KV gratuito ha 1.000 scritture al giorno (condivise con l'aggiornamento eventi) e chiunque potrebbe consumarle cercando titoli casuali; la Cache API non ha quel limite. Verificato su staging (pages.dev): prima richiesta 3,4 s `MISS`, poi 0,25-0,3 s `HIT`, contenuto identico, varianti di maiuscole/spazi = stessa voce, lingua diversa = voce diversa. 15 test (funzioni pure + gestore con cache e sorgenti simulate). Non si memorizzano risposte senza elementi; durata 1 h se YouTube manca. Limite noto: cache per datacenter, non globale.

**Problema:** 8 chiamate parallele per ogni apertura InfoPanel, senza cache. YouTube esaurisce in ore.

**Implementazione:**
```typescript
// In entity-media.ts, prima delle fetch parallele:
const cacheKey = `media:${title}:${locale}`;
const cached = await env.VIAGGIATORE_KV.get(cacheKey, { type: 'json' });
if (cached) return new Response(JSON.stringify(cached), {
  headers: { 'Content-Type': 'application/json', 'X-Cache': 'HIT' }
});

// ... fetch parallele alle 8 sorgenti ...

// Dopo aver costruito il risultato:
await env.VIAGGIATORE_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 86400 }); // 24h
```

**Stima impatto:** 90% di riduzione delle call YouTube con le 50 entità più cercate (Colosseo, Da Vinci, Napoleone...). La quota YouTube torna utilizzabile anche con migliaia di utenti.

**Admin Guide update:** §4.1 YouTube (aggiornare comportamento quota), §2.2 (aggiornare descrizione VIAGGIATORE_KV).

---

### A2 — Uptime monitoring automatico

> **Stato 26/12/2026: FATTO con UptimeRobot (piano gratuito).** 3 monitor HTTP(s) ogni 5 min, tutti Up: sito, `/api/events`, lettura DB Supabase (tiene attivo il progetto). Rete di sicurezza indipendente: workflow `supabase-keepalive.yml` (cron giornaliero). Verificato sui termini: uso commerciale ammesso, nessuna garanzia di gratuita' futura; Better Stack verificato e non migliore ("Free for personal use"). **Alla commercializzazione:** rivalutare (UptimeRobot Solo 10 EUR/mese, 60 s, ma solo 10 monitor). Non fatti: Better Stack su `/api/entity-chat` e Slack.

**Problema:** Incidenti scoperti solo quando qualcuno segnala. Con utenti paganti, ogni minuto di downtime non rilevato è un problema.

**Setup (senza codice):**
1. **UptimeRobot** (free, 50 monitor, 5 min interval):
   - Monitor 1: `https://viaggiatore-nel-tempo.pages.dev` → HTTP 200
   - Monitor 2: `https://viaggiatore-nel-tempo.pages.dev/api/events` → HTTP 200
   - Alert: email + Slack webhook

2. **Better Stack** (free tier, 3 monitor, 3 min interval):
   - Monitor su `/api/entity-chat` con POST body e verifica risposta
   - Alert: SMS + email

**Admin Guide update:** §7.5 Monitoraggio — aggiungere URL dashboard UptimeRobot e Better Stack, aggiornare frequenza e canali di alert.

---

### A3 — Restrizione YouTube API key e proxy MapTiler

> **Stato 26/12/2026: A3a FATTO, con una correzione del piano.** La restrizione per HTTP referrer descritta sotto NON e' applicabile: la chiave YouTube e' usata dal server (`functions/api/entity-media.ts`), che non invia Referer, e Google rifiuterebbe le chiamate (i video sparirebbero senza errori). Applicata invece la **restrizione all'API** (solo YouTube Data API v3) in Google Cloud; chiave assente dal bundle pubblico; verificato: 4 video per ogni ricerca prima e dopo. A3b (proxy MapTiler) ancora da fare: li' la chiave e' davvero nel bundle (`VITE_MAPTILER_KEY`), quindi per MapTiler vale la restrizione per referrer.

> **Stato 26/12/2026: A3b FATTO senza proxy.** Il proxy proposto sotto NON e' stato realizzato: il globo carica centinaia di tile di terreno per vista e passarle da una Pages Function consumerebbe in fretta il limite gratuito di richieste dei Workers (stima, non misurata). Applicata invece la restrizione **Allowed HTTP origins** di MapTiler (solo i due domini del sito, senza localhost ne' wildcard). Verificato: 200 da produzione e staging, 403 da sito estraneo, da altro pages.dev e senza Origin. **Alla commercializzazione (nuova voce C8):** il piano gratuito MapTiler e' per uso non commerciale e ha limiti mensili (100k richieste, 2k sessioni 3D); passare a Flex (30 USD/mese) e confermare con MapTiler l'uso commerciale.

**Problema A:** YouTube API key non ristretta → può essere usata da chiunque.
**Problema B:** `VITE_MAPTILER_KEY` hardcodata nel bundle JS → visibile a chiunque.

**Fix YouTube:** Google Cloud Console → Credentials → Edit key → Application restrictions:
- HTTP referrers → `viaggiatore-nel-tempo.pages.dev/*` e `test-viaggiatore-nel-tempo.pages.dev/*`

**Fix MapTiler — nuovo proxy CF Function:**
```typescript
// functions/maptiler/[[path]].ts (nuovo file)
export async function onRequest({ request, params, env }) {
  const path = params.path?.join('/') ?? '';
  const url = `https://api.maptiler.com/${path}?key=${env.MAPTILER_API_KEY}`;
  return fetch(url, { headers: { 'User-Agent': 'ViaggiatoreNelTempo/1.0' } });
}
```

Aggiornare CesiumJS config in `App.tsx` per usare `/maptiler/` invece dell'URL diretto con key.
Spostare `VITE_MAPTILER_KEY` → `MAPTILER_API_KEY` (variabile runtime CF Pages, non più build-time).

**Admin Guide update:** §2.2 (rimuovere VITE_MAPTILER_KEY build-time, aggiungere MAPTILER_API_KEY runtime), §2.3 (aggiungere GET /maptiler/[[path]]), §4.11 MapTiler.

---

### A4 — Rollback non-distruttivo con `git revert`

**Problema:** Il rollback attuale usa `git reset --hard` + force push, che riscrive la storia.

**Nuovo runbook rollback:**
```bash
# Identificare il commit da rollare (l'ultimo merge di staging su main)
git log --oneline main | head -5

# Revert non-distruttivo (crea un nuovo commit che annulla le modifiche)
git checkout main
git revert {commit-sha} --no-edit
git push origin main   # nessun force push necessario
# Il push triggera deploy.yml automaticamente
```

**Quando usare reset --hard (ancora valido):** solo se il rollback riguarda più commit e si vuole tornare a uno stato precedente ben definito tramite i tag backup. In questo caso si usa il tag esistente e si fa `git revert {tag}..HEAD` per revertire la sequenza.

**Admin Guide update:** §7.2 Rollback produzione — aggiornare con la nuova procedura.

---

### A5 — Social login: Google OAuth

**Problema:** Solo email/password → 70-85% degli utenti consumer preferisce social login.

**Implementazione:**
1. Google Cloud Console → Progetto → OAuth 2.0 → Create credentials → Web app
   - Authorized redirect: `https://{supabase-project}.supabase.co/auth/v1/callback`
2. Supabase Dashboard → Auth → Providers → Google → abilita con Client ID + Secret
3. `src/components/AuthModal.tsx` — aggiungere pulsante:
```tsx
<button onClick={() => supabase.auth.signInWithOAuth({ provider: 'google' })}>
  Continua con Google
</button>
```

**Admin Guide update:** §3.3 Auth — aggiungere provider Google, aggiornare Redirect URLs.

---

### A6 — Custom domain

**Problema:** `viaggiatore-nel-tempo.pages.dev` non è professionale per un prodotto a pagamento.

**Azione:** Nessun codice — solo configurazione DNS.
1. Registrare dominio (es. `viaggiatoreneltempo.it` o `app.viaggiatoreneltempo.it`)
2. CF Pages → Progetto → Custom domains → Add domain
3. Seguire le istruzioni per la configurazione DNS (record CNAME)
4. CF gestisce SSL automaticamente (Let's Encrypt)
5. Aggiornare Supabase Redirect URLs con il nuovo dominio

**Admin Guide update:** §2.1 Progetti (aggiungere colonna "Dominio custom"), §3.3 Auth Redirect URLs.

---

### A7 — Attribution Europeana nei media card

> **Stato 26/12/2026: A7 e A8 FATTI, ampliati a tutte le sorgenti (IN PRODUZIONE dal 26/12/2026, verificato: attribuzione su ogni elemento, nessuna licenza NC/ND, Met di nuovo presente; Wikimedia non compare nei 4 titoli provati, per il suo errore "troppo occupato" intermittente).** Nuovi campi `attribution` e `license` su ogni elemento, mostrati nella card; Europeana con `reusability=open` e "Istituzione via Europeana"; Archive solo CC aperte; Wikimedia/OpenVerse/Met/Smithsonian/DPLA/YouTube con credito. Vedi Admin Guide §4.14. **Scoperte lungo la strada (pre-esistenti, corrette):** il Met aveva dismesso l'endpoint di ricerca il 01/10/2026 (410), Wikimedia rifiutava (403) le richieste senza User-Agent, DPLA rispondeva sempre 400 per il parametro `fields`: tre sorgenti su otto non hanno mai/piu' funzionato dal server. Titoli YouTube con entita' HTML (`&#39;`) ripuliti. 31 test automatici (cache + licenze). Provato con API reali su staging; card verificate nel browser con i fogli di stile veri.

**Problema:** Termini Europeana richiedono attribution istituzionale visibile (es. "Rijksmuseum via Europeana"), non solo il generico "Europeana".

**Implementazione:** Il campo `dataProvider` è già nella risposta Europeana API.
```typescript
// In entity-media.ts, fetch Europeana:
items: data.items.map(item => ({
  ...item,
  source: 'europeana',
  attribution: `${item.dataProvider?.[0] ?? 'Europeana'} via Europeana`
}))
```

```tsx
// In InfoPanel.tsx, media card:
{item.attribution && <span className="media-card__attribution">{item.attribution}</span>}
```

**Admin Guide update:** §4.2 Europeana — aggiungere nota "attribution implementata nel render".

---

### A8 — Filtro licenze Archive.org

> **Stato 26/12/2026: FATTO insieme ad A7** (filtro `licenseurl:*creativecommons.org*` + solo licenze aperte: CC BY, CC BY-SA, CC0, pubblico dominio; NC/ND esclusi).

**Problema:** Archive.org restituisce materiale con licenze eterogenee, alcune non adatte all'uso commerciale.

**Implementazione:**
```typescript
// In entity-media.ts, fetch Archive.org:
const url = `https://archive.org/advancedsearch.php?q=${q}` +
  `+AND+(licenseurl:*creativecommons* OR licenseurl:*public+domain*)` +
  `&fl=identifier,title,mediatype,description,licenseurl&output=json&rows=3`;
```

**Admin Guide update:** §4.7 Internet Archive — aggiungere filtro licenze al dettaglio.

---

### A9 — Error tracking con Sentry (free tier)

> **Stato 26/12/2026: IN PRODUZIONE e verificato.** Progetto Sentry `javascript-react` (regione UE, de.sentry.io), `VITE_SENTRY_DSN` nei GitHub Secrets. Errore di prova su staging arrivato con environment `staging`, release = commit, senza utente ne' query nell'URL; in produzione il bundle contiene il DSN e non pubblica file `.map`. Differenze dal piano: (1) SDK v11, i cui valori predefiniti raccolgono utente/cookie/intestazioni/query -> spenti con `dataCollection` + ripulitore proprio (testato: 8 test unitari e prova nel browser con trasporto finto: payload senza utente, email, token, query); (2) regione UE obbligatoria (si sceglie alla creazione dell'organizzazione); (3) tetto di 20 eventi per sessione, filtro del rumore, ErrorBoundary con schermata di errore (prima schermo bianco); (4) source map caricate con `@sentry/cli` (non il plugin Vite, per non dipendere dalla compatibilita' con Vite 8) e cancellate prima del deploy, solo se c'e' il token. Senza `VITE_SENTRY_DSN` e' tutto un no-op. Admin Guide v1.19 (§4.15).

**Problema:** Errori JS in produzione non vengono catturati centralmente. Per un prodotto commerciale, sapere quando e dove si rompe qualcosa è fondamentale.

**Implementazione:**
1. Creare progetto su sentry.io (free tier: 5000 errori/mese)
2. `npm install @sentry/react @sentry/vite-plugin`
3. Inizializzare in `src/main.tsx`:
```typescript
import * as Sentry from '@sentry/react';
Sentry.init({ dsn: import.meta.env.VITE_SENTRY_DSN, environment: 'production' });
```
4. Aggiungere `VITE_SENTRY_DSN` ai GitHub Secrets + build

**Admin Guide update:** §2.4 Build configuration (aggiungere VITE_SENTRY_DSN), §7.5 Monitoraggio (aggiungere Sentry dashboard).

---

## Sprint 3 — Medi (roadmap 3–6 mesi)

---

### M1 — CSP (Content Security Policy)

**Implementazione:** Aggiungere file `public/_headers`:
```
/*
  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' https://*.supabase.co https://api.groq.com https://*.wikipedia.org https://query.wikidata.org https://*.europeana.eu https://api.dp.la https://api.si.edu https://api.openverse.org https://collectionapi.metmuseum.org https://commons.wikimedia.org https://archive.org https://api.maptiler.com; frame-ancestors 'none'; form-action 'self';
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
```

Testare con report-only mode prima di applicare definitivamente.

**Admin Guide update:** §2.4 Build configuration (documentare file _headers).

---

### M2 — MFA per admin + audit trail

**Implementazione in due parti:**

**Parte A — MFA TOTP:**
Supabase supporta MFA nativamente. Aggiungere un hook auth che richiede MFA per gli utenti con `role = 'admin'`.

**Parte B — Audit trail:**
```sql
CREATE TABLE admin_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES auth.users(id),
  action text NOT NULL,            -- 'promote_user', 'refresh_wikidata', 'delete_user'
  target_user_id uuid,
  metadata jsonb,
  created_at timestamptz DEFAULT now()
);
```

Ogni CF Function admin logga in `admin_audit` prima di eseguire l'azione.

**Admin Guide update:** §3.2 Schema (aggiungere tabella admin_audit), §8.4 Come aggiungere un admin (aggiungere nota audit).

---

### M3 — Ruoli granulari per modello freemium

**Implementazione:**
```sql
-- Separare ruolo da piano
ALTER TABLE profiles ADD COLUMN plan text DEFAULT 'free' CHECK (plan IN ('free', 'premium', 'edu'));
-- role rimane 'user' | 'admin'
```

```sql
CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  plan text NOT NULL,
  stripe_subscription_id text,
  stripe_customer_id text,
  current_period_end timestamptz,
  status text DEFAULT 'active',
  created_at timestamptz DEFAULT now()
);
```

**Admin Guide update:** §3.2 Schema (aggiungere plan in profiles, aggiungere tabella subscriptions).

---

### M4 — Wikidata refresh: stato persistito in KV

**Problema:** Dopo `POST /api/refresh`, non si sa se ha avuto successo.

**Implementazione:**
```typescript
// In _wikidata.ts, alla fine di fetchWikidataEvents():
await env.VIAGGIATORE_KV.put('refresh_status', JSON.stringify({
  success: true,
  timestamp: new Date().toISOString(),
  eventCount: events.length
}));

// In caso di errore:
await env.VIAGGIATORE_KV.put('refresh_status', JSON.stringify({
  success: false,
  timestamp: new Date().toISOString(),
  error: err.message
}));
```

L'Admin panel mostra questo stato nel blocco "Architettura → Wikidata".

**Admin Guide update:** §7.4 Wikidata refresh (documentare come leggere lo stato).

---

### M5 — SEO: landing page statica indicizzabile

**Problema:** React SPA pura = HTML vuoto per i crawler = zero traffico organico.

**Soluzione minima (senza SSR):**
Creare `public/index-seo.html` con contenuto statico per la landing page, servita separatamente da `/app` (la SPA). CF Pages serve i file statici direttamente.

**Soluzione completa:** Vite SSR con rendering lato server per le pagine degli eventi più importanti. Richiede refactoring significativo — valutare solo se il traffico organico diventa un canale rilevante.

**Admin Guide update:** §1.3 Flusso dati (aggiungere percorso SEO landing).

---

### M6 — Wikipedia: proxy CF Function con cache KV

**Problema:** Chiamate Wikipedia browser-side senza UA identificativo, senza cache, potenzialmente bloccabili da Wikipedia per alto traffico.

**Implementazione:**
```typescript
// functions/api/wikipedia.ts (nuovo file)
// GET /api/wikipedia?title=...&lang=...&action=...
export async function onRequestGet({ request, env }) {
  const { searchParams } = new URL(request.url);
  const title = searchParams.get('title') ?? '';
  const lang = searchParams.get('lang') ?? 'it';
  const action = searchParams.get('action') ?? 'query';

  const cacheKey = `wiki:${lang}:${title}`;
  const cached = await env.VIAGGIATORE_KV.get(cacheKey, { type: 'json' });
  if (cached) return new Response(JSON.stringify(cached));

  const wikiUrl = `https://${lang}.wikipedia.org/w/api.php?...`;
  const response = await fetch(wikiUrl, {
    headers: { 'User-Agent': 'ViaggiatoreNelTempo/1.0 (https://viaggiatore-nel-tempo.pages.dev)' }
  });
  const data = await response.json();

  await env.VIAGGIATORE_KV.put(cacheKey, JSON.stringify(data), { expirationTtl: 3600 }); // 1h
  return new Response(JSON.stringify(data));
}
```

**Admin Guide update:** §2.3 Endpoint (aggiungere GET /api/wikipedia), §4.9 Wikipedia (aggiornare da browser-side a proxied).

---

### M7 — Bundle ottimizzazione: dataset su CF R2

**Problema:** Bundle da 2.1 MB con dataset storico incluso. Ogni aggiornamento contenuti = rebuild.

**Soluzione architetturale:** Spostare i chunk era-* su Cloudflare R2 (object storage, compatibile S3, $0.015/GB/mese). Il bundle carica solo l'indice al boot, lazy-fetcha i chunk al click per era.

**Impatto:** Riduzione bundle stimata 70% (da ~2.1 MB a ~600 KB). Aggiornamento contenuti possibile senza rebuild (upload diretto su R2).

**Admin Guide update:** §1.1 Stack (aggiungere CF R2), §1.3 Flusso dati (aggiornare caricamento dataset).

---

### M8 — Analytics privacy-friendly

**Problema:** Nessun dato sull'engagement degli utenti. Come si misura se il prodotto funziona?

**Soluzione:** Cloudflare Web Analytics (già incluso in CF Pages, zero config, privacy-compliant, nessun cookie).

**Setup:** CF Pages Dashboard → Analytics → Enable Web Analytics → copia snippet in `index.html`.

Alternativa più ricca: Plausible Analytics ($9/mese, GDPR-compliant by design, nessun cookie, dati in EU).

**Admin Guide update:** §7.5 Monitoraggio (aggiungere dashboard analytics, metriche chiave da monitorare).

---

## Riepilogo e dipendenze

```
Sprint 1 — Critici (blockers al lancio)
  C1 Rate limiting ─────────────────── nessuna dipendenza
  C2 JWT unificato ─────────────────── dipende da C3 (nuovo progetto Supabase)
  C3 Supabase Pro + EU ─────────────── nessuna dipendenza
  C4 Account deletion ──────────────── dipende da C2
  C5 search_logs opt-in + retention ── dipende da C3 (schema migration)
  C6 Metering AI ───────────────────── dipende da C3 (schema migration)
  C7 Groq paid ─────────────────────── nessuna dipendenza (solo config)

Sprint 2 — Alti (entro 1 mese dal lancio)
  A1 Cache entity-media ────────────── nessuna dipendenza
  A2 Uptime monitoring ─────────────── nessuna dipendenza (config esterna)
  A3 API key restriction + MapTiler ── nessuna dipendenza
  A4 Rollback git revert ───────────── nessuna dipendenza (aggiornamento runbook)
  A5 Social login Google ───────────── dipende da C3 (nuovo progetto Supabase)
  A6 Custom domain ─────────────────── nessuna dipendenza
  A7 Europeana attribution ─────────── nessuna dipendenza
  A8 Archive.org filtro licenze ────── nessuna dipendenza
  A9 Sentry error tracking ─────────── nessuna dipendenza

Sprint 3 — Medi (roadmap 3–6 mesi)
  M1 CSP headers ───────────────────── dipende da A3 (MapTiler proxy)
  M2 MFA + audit trail ─────────────── dipende da C2, C3
  M3 Ruoli granulari ───────────────── dipende da C6 (metering)
  M4 Wikidata stato refresh ────────── nessuna dipendenza
  M5 SEO landing page ──────────────── dipende da A6 (custom domain)
  M6 Wikipedia proxy ───────────────── nessuna dipendenza
  M7 Bundle → CF R2 ────────────────── nessuna dipendenza immediata
  M8 Analytics ─────────────────────── dipende da A6 (custom domain)
```

**Ordine consigliato per Sprint 1:** C3 → C7 → C2 → C1 → C4 → C5 → C6
(Migrare prima Supabase, poi aggiornare JWT, poi aggiungere le feature che dipendono dal nuovo schema)

---

## Registro avanzamento e azioni in sospeso

> **Regola:** ogni azione lasciata in sospeso va scritta qui (e in memoria: `project_pending_backlog.md`) nel momento in cui nasce, non a fine sessione. Aggiornare lo stato a ogni passo. Ultimo aggiornamento: 27/12/2026 (G1, P14 e G2 fase 1 in produzione; G2 fase 2 in produzione e attiva).

### Completato e in produzione

| Voce | Data | Note |
|------|------|------|
| C1 / C1b / C1c — rate limiting per IP | 22/12/2026 | Contatore atomico in Durable Object (`workers/rate-limiter`), soglie via env `RL_*`, fail-open con log. Verificato in produzione (20×400 poi 429) |
| F1 / F1b — chat AI senza 502 | 23/12/2026 | JSON mode Groq + retry senza JSON mode su 400 + fallback in prosa |
| F2 — chat: 429 `ai_busy` + countdown quando Groq e' saturo | 23/12/2026 | Verificato su staging (6/10 richieste in raffica -> 429, retryAfter 13-15s; UI: messaggio dedicato + banner). Promosso in produzione il 23/12/2026 |
| DEP — dipendenze vulnerabili | 24/12/2026 | `npm audit fix`: 5 vulnerabilita' (2 critiche, 3 alte) -> 0. Solo package-lock.json. Verificato su staging da Nicola (globo, schede, pannello AI), promosso in produzione |
| Fix codifica UTF-8 dati | 23/12/2026 | 144 sequenze riparate in `era-antica`, `era-preistoria`, `events-index` (introdotte il 20/10/2026, commit d7a3147) |
| A9 — Sentry (error tracking, regione UE, privacy by default) | 26/12/2026 | Commit c323517. Verificato su staging (errore di prova ricevuto, environment `staging`, nessun dato personale); promosso in produzione, bundle con DSN, nessuna source map pubblicata. Admin Guide v1.19 (§4.15) |

### In corso

| Voce | Stato | Prossimo passo |
|------|-------|----------------|
| G2 fase 1 — registro modelli AI, failover con quarantena, `/api/ai-health` | **In produzione dal 25/12/2026** (tag prod-backup-20261225-173515). `_models.ts` (registro unico), quarantena nel DO (istanza `model-health`), classificazione errori (5028/5007/5035, Groq decommissioned/404), timeout fallback (P15), `summarize` sul registro (P16: 502 → 200). 25 test unitari ok. Collaudo staging: 5/5 candidati OK; `llama-3.3-70b-versatile` (non verificato) rilevato come inesistente e rimosso. **Prova dal vivo del failover Groq riuscita su staging** con `GROQ_MODEL` finto: chat 200 da groq (3,7 s la prima, 1,1 s la seconda) e modello finto in quarantena; variabile poi rimossa. Verifica produzione: `/api/ai-health` 404 (senza segreto), `summarize` 200, analisi 200 groq, chat 401 senza token (C6). Admin Guide v1.11 | Nessuna |
| G2 fase 2 — controllo giornaliero + segnalazioni | **In produzione e attiva dal 25/12/2026** (main 1e55e5e). `AI_HEALTH_SECRET` impostata in Cloudflare produzione e nei GitHub Secrets, permesso PR attivato, notifiche email verificate. Collaudo reale: giro dry_run OK, giro reale OK (modelli tutti ok, PR #1 aperta verso staging per `allam-2-7b`). Percorso Issue non ancora visto dal vivo (scatta solo con un modello ritirato). Admin Guide v1.12 (§5.5) | Decisione di Nicola su PR #1 (modello piccolo, orientato all'arabo: probabilmente da chiudere). Cron attivo ogni giorno 06:17 UTC |

### Da fare, in ordine (decisi con Nicola)

1. ~~**DEP — aggiornamento dipendenze vulnerabili**~~ (completato 24/12/2026) (incremento separato, NON mescolare con altre feature). `npm audit` del 23/12/2026: 5 vulnerabilita' (2 critiche, 3 alte), tutte con fix disponibile: `vite` 8.3.0–8.3.6 (critica, RCE del dev server esposto in rete), `cross-spawn` 7.0.0–7.1.0 (critica, injection su Windows, indiretta), `react-router` + `react-router-dom` <7.18.5 (alta, DoS SSR e prototype pollution), `dompurify` <=3.4.18 (alta, indiretta). Rischio runtime stimato basso (sito statico su CF Pages, app SPA), ma da verificare in dettaglio. Procedura: branch dedicato, `npm audit fix` o upgrade mirato, `npm run build`, test su staging, poi produzione con approvazione.
2. ~~**C6 — metering AI per utente.**~~ (in corso, vedi sopra; decisione di Nicola 24/12: tabella sul progetto Supabase attuale, da migrare con C3b).
3. **G1 — Budget Groq consapevole dei limiti (approvato da Nicola il 24/12, in corso: vedi sopra).** Durable Object globale che legge gli header `x-ratelimit-*` restituiti da Groq (limite, token rimanenti, reset: si adatta da solo al piano) e prima di ogni chiamata decide: ok / usa subito il fallback Workers AI / 429 con attesa esatta / breve coda (<=8s). Non aumenta la capacita' (con il piano free ~4 chat al minuto per TUTTI), la rende prevedibile ed equa. Da verificare: gli header esistono davvero nelle risposte Groq di questo modello; eventuali limiti giornalieri (RPD/TPD) non ancora osservati. Costo: ~1 sessione, nessun costo (DO free: +1 richiesta DO per chat). Alternativa a costo zero e codice zero: abbassare `RL_ENTITY_CHAT` (oggi 20/min per IP, molto sopra la capacita' Groq) a 6-8, ma non da garanzie globali.
4. **G2 — Registro modelli AI con failover e controllo automatico (proposto 25/12, in attesa di conferma).** Motivo: i modelli vengono ritirati (Workers AI: molti con errore 5028 nel 2026; il modello del fallback non era nemmeno disponibile nel piano Free) e oggi gli id sono sparsi in 6 punti di 2 file. (a) registro unico `_models.ts` con candidati in ordine per ruolo; (b) failover a runtime con quarantena temporanea dei modelli ritirati (memoria nel DO esistente); (c) controllo giornaliero con GitHub Actions + endpoint protetto `/api/ai-health`, che apre una Issue e propone una PR se un modello e' ritirato o ne compare uno nuovo; (d) opz.: sezione "Modelli AI" nel pannello Admin. Regola: failover tra modelli GIA' approvati = automatico; ingresso di un modello NUOVO = proposto automaticamente, approvato da Nicola e passato da staging. Costo: ~2 sessioni, 0 euro.
5. Prossimi incrementi del piano (vedi Sprint 2): A1 cache entity-media, A7+A8 attribution/licenze, A3b proxy MapTiler, A9 Sentry; C2/C4/C5/A5 dipendono dal progetto Supabase EU (C3b).

### Fase sicurezza (decisa da Nicola il 27/12/2026: prima mettere in sicurezza il sito, poi le migliorie funzionali)

Ordine proposto (tutto a costo zero; C3, C7 e A6 restano rimandati alla commercializzazione):

1. ~~**C2 + P23**~~ — **fatto, in produzione il 27/12/2026** (resta solo `JWT_SECRET` da cancellare in Cloudflare).
2. ~~**C4 (verifica)**~~ — **fatto, in produzione il 28/12/2026.** Provato su staging con un account di prova (registrato, eliminato dal profilo, sparito da `auth.users` e `profiles`; i log restano con `user_id` NULL). Corretto l'header (`X-Supabase-Token`); aggiunto il secret `SUPABASE_SERVICE_ROLE_KEY` su staging. In produzione l'endpoint risponde 401 senza token (il secret c'e'). Resta facoltativo: prova reale in produzione con un account `+prova2` (Nicola). Vedi anche P25 (chiave legacy).
3. ~~**M1**~~ — **fatto, in produzione il 28/12/2026** (`public/_headers`, Admin Guide §2.5): `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS e CSP applicata; verificato dall'esterno sul sito pubblico. In piu': menu ACC e finestre login/profilo/admin sopra i pannelli (P22 parziale). Resta: giro di prova di Nicola su produzione con F12.
4. ~~**C5**~~ — **fatto, in produzione il 30/12/2026** (migrazione 006 su staging e produzione, Admin Guide v1.25). Provato in produzione con un account reale: registrazione con profilo creato, consenso salvato dal profilo, ricerca registrata (riga in `search_logs` con `user_id`), "Cancella le mie ricerche registrate" che la elimina, quattro policy esatte, `pg_cron` attivo (`delete-old-search-logs`, domenica 03:00 UTC), ricerche raccolte senza consenso eliminate. Nota: in produzione `search_logs.id` e' `uuid` (la migrazione 002 dice `bigserial`): conferma di P21.
5. **A4** — **codice su staging dal 30/12/2026** (`.github/workflows/rollback-prod.yml`, Admin Guide v1.26 §7.2, skill sdlc-pipeline aggiornata): nuovo commit invece di `reset --hard` + push forzato, tag di sicurezza `prod-pre-rollback-*`, modalita' prova (`confirm=no`). Comandi provati in un repository di prova locale (albero identico al tag, storia preservata, seconda esecuzione senza effetti, staging si riallinea in fast-forward). **IN PRODUZIONE dal 30/12/2026**; prova con `confirm=no` eseguita in produzione (elenca commit e file, non modifica nulla). Difetto trovato con la prova e corretto su staging (da promuovere): un rollback a un tag precedente ai workflow avrebbe cancellato anche `rollback-prod.yml` e riportato indietro il deploy; ora la cartella `.github` non viene toccata. Corretto rispetto al piano originale: un push del bot non avvia i workflow, quindi il deploy si lancia con `gh workflow run deploy.yml`.
6. **M2** — MFA (TOTP, gratuito in Supabase) per gli admin e tabella di audit.
7. **P21** — allineare lo schema di produzione alle migrazioni; **P18** — crediti delle foto Wikipedia (obbligo di licenza); **P22** — logout non trovabile (igiene di sicurezza sui dispositivi condivisi).

Dopo questa fase: riprendere A5, M3-M8, G2 fase 3, P19 e le altre migliorie funzionali.

### Piccole voci in sospeso (da decidere o verificare)

| ID | Voce | Dettaglio |
|----|------|-----------|
| P1 | Controllo codifica su altre sorgenti | Il fix UTF-8 ha riparato solo i 3 file dati. Il testo che arriva da Wikipedia nel pannello e le altre sorgenti non sono stati controllati |
| P2 | Fallback in prosa: formattazione | Quando la chat risponde in prosa (fallback F1) i punti elenco compaiono in linea nello stesso paragrafo. Migliorabile |
| P3 | Staging senza Workers AI? | Sospetto: su staging manca il binding `AI`, quindi nessun fallback quando Groq e' saturo (in produzione il binding c'e'). Da verificare nel dashboard del progetto `test-viaggiatore-nel-tempo` |
| P4 | Errori console e lentezza dopo il test C1 | Nei test di staging erano comparsi molti errori rossi/arancioni in DevTools e il sito sembrava rallentato. Mai analizzati a parte |
| P5 | Admin su staging: refresh Wikidata | L'header Bearer dell'admin sostituisce le credenziali Basic e il middleware risponde 401. Fix possibile (ammettere `POST /api/refresh` con Bearer nel middleware): modifica il controllo accessi di staging, da concordare |
| P6 | Retry lato server con Groq saturo | Opzionale: se Groq indica attesa <=3s, attendere e ritentare una volta in modo invisibile all'utente |
| P7 | Quota Durable Object | Piano Free: 100.000 richieste/giorno, 1 per chiamata API protetta. Monitorare prima del lancio; oltre serve Workers Paid (5 USD/mese) |
| P10 | C6: metering di summarize | La colonna `summarize_count` esiste ma `/api/summarize` non e' ancora misurato (il client non lo chiama dal codice cercato). Da fare quando si decide la quota del briefing |
| P12 | Admin: consumo non visibile | Gli admin sono esenti e non vedono nessun contatore; il consumo si legge solo con query SQL su `ai_usage` (vedi Admin Guide §3.2). Eventuale vista nel pannello Admin da valutare con M3 (ruoli) |
| P13 | (risolto, IN PRODUZIONE dal 26/12/2026, verificato: senza token, token spazzatura, firma falsa e chiave pubblica come token danno 401 auth_required; analisi 200) Metering: 401 da chiave API errata | `meterAiUsage` ora distingue: JWT scaduto/non valido (PGRST301/303, bad_jwt) = `auth_required`; 42501 con token senza ruolo authenticated (chiave pubblica usata come token) = `auth_required` (niente bypass); "Invalid API key" e permessi mancanti con utente loggato = configurazione, fail-open con log. Verificato contro le risposte reali di Supabase (token spazzatura, firma non valida, chiave sbagliata, chiave come bearer). 7 test nuovi |
| P14 | Fallback Workers AI lento e con quota | Corretto il 25/12 (modelli validi nel Free). Resta lento (11-25 s per un'analisi) e limitato dalla quota giornaliera gratuita di Workers AI: e' un ripiego, non una capacita' aggiuntiva. La soluzione di fondo e' il piano Groq a pagamento (C7) |
| P15 | (risolto in G2 fase 1) Fallback Workers AI: limite di tempo | In produzione una risposta del fallback e' arrivata dopo 54 s (le altre 9 s). Aggiungere un timeout (es. 30 s) per passare al modello successivo o rispondere 429 invece di far attendere |
| P16 | (risolto in G2 fase 1) `/api/summarize` risponde 502 | Usa ancora `@cf/deepseek-ai/deepseek-v4.1-flash-1017` (non disponibile nel piano Free, errore 5035) con `AI_MODEL=groq` che cade nel ramo Workers AI. 502 verificato il 25/12 in produzione e staging. Nessun impatto utente: il client non lo chiama (nessun riferimento in src/). Da decidere: agganciarlo al registro G2 oppure rimuoverlo |
| P17 | (risolto, IN PRODUZIONE dal 27/12/2026) Migrazioni senza GRANT espliciti | Migrazioni 004 (`health()`) e 005 (GRANT minimi, indipendente dai nomi delle sequenze) applicate su staging e produzione. Prima: in produzione `anon` e `authenticated` avevano tutti i permessi sulle 4 tabelle e `profiles_own_rw` non limitava le colonne (un utente registrato avrebbe potuto farsi admin; verificato che l'unico admin e' Nicola, nessuno sfruttato). Ora: `anon` nessun permesso (solo `health()`), `authenticated` solo i necessari, UPDATE solo su `profiles.deleted_at`. Verificato dall'esterno su entrambi gli ambienti (health 200, tabelle 401/42501, PATCH anonimo respinto) e con l'app (Nicola: login, Admin, ricerca, chat in produzione). Monitor UptimeRobot spostato su `rpc/health`; keep-alive promosso e provato (produzione e staging 200). Da C3b: eseguire 001-005 su ogni nuovo progetto (vedi P21 per le differenze di schema). Admin Guide v1.20 §3.2. |
| P18 | Striscia immagini Wikipedia senza crediti | `fetchWikiImages` in `InfoPanel.tsx` mostra le foto della voce Wikipedia senza autore ne' licenza e collega al file grezzo (`upload.wikimedia.org`) invece che alla pagina file di Commons. Stessa logica di A7: servirebbe `extmetadata` (Artist, LicenseShortName) e link alla pagina del file. Da fare prima di commercializzare |
| P19 | OpenVerse: 429 dal server Cloudflare | Le richieste anonime risultano throttled (quota condivisa tra IP Cloudflare, ~17 ore di attesa). Serve registrazione + token OAuth2 con rinnovo; oggi la sorgente non restituisce nulla (fail-open). Decidere se serve o toglierla. Wikimedia e Met danno risultati intermittenti (Wikimedia: `cirrussearch-too-busy-error` ogni tanto; Met: 5 chiamate in parallelo con timeout 3 s) e una risposta incompleta puo' restare in cache fino a 24 h |
| P20 | Sentry: rifiniture dopo A9 | **Fatto il 27/12/2026:** IP non salvati (impostazione a livello di organizzazione) e *Allowed Domains* limitato a produzione e staging; verificato con un secondo errore di prova da staging (arrivato). **Resta:** (a) facoltativo: source map leggibili (Organization Auth Token come `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` e `SENTRY_PROJECT` nei GitHub Secrets; il workflow le carica gia' e le cancella dal deploy); (b) prima di commercializzare: aggiungere Sentry (server in Germania, nessun dato personale) all'informativa privacy e controllare la quota (free 5.000 errori/mese, comportamento a quota esaurita non documentato); (c) facoltativo: eliminare gli errori di prova JAVASCRIPT-REACT-1 e -2 |
| P21 | Schema di produzione diverso dalle migrazioni | 27/12: applicando la 005 in produzione e' emerso che `search_logs_id_seq` non esiste (la migrazione 002 crea `id bigserial`; in produzione la tabella e' stata evidentemente creata a mano, e l'Admin Guide §3.2 descrive `id uuid`). Script 005 reso indipendente dai nomi delle sequenze. Da fare: confrontare colonne e tipi di `profiles`, `access_logs`, `search_logs`, `ai_usage` fra produzione e staging (`select table_name, column_name, data_type, column_default from information_schema.columns where table_schema = 'public' order by 1, ordinal_position`) e allineare migrazioni o guida PRIMA di C3b (un progetto nuovo creato dalle migrazioni non sarebbe identico alla produzione). **Altro caso (30/12/2026, provando C5):** su staging `search_logs` aveva policy create a mano con altri nomi ("insert own search log", "admin can read all") e `profiles` due policy di sola lettura in piu' ("Users can view own profile", "users_read_own_profile"). Le policy si sommano: una vecchia INSERT permissiva annullava il controllo sul consenso. La 006 ora elimina TUTTE le policy di `search_logs` e ricrea solo quelle volute. Per le altre tabelle: confrontare `select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname='public'` fra staging e produzione. |
| P22 | Logout/account difficile da trovare | 27-28/12/2026: non e' sparito, e' il pulsante **ACC** (LOG se non loggati) nella Bridge Console, tra LANG e HUD (`BridgeConsole.tsx`, `onAuthClick` in `App.tsx`): apre un menu flottante (profilo, Admin Panel, Esci) a `bottom:140px; right:10px` (`.user-menu--floating`). Problema di usabilita': sigla piccola e poco chiara, nessuna icona riconoscibile, e Nicola non l'ha riconosciuto. Da fare nella fase funzionale: icona/etichetta chiara (es. nome utente o icona persona) e voce "Esci" piu' visibile, verifica anche su mobile (`MobileTabOverlay.tsx`). Verifica visiva nell'app reale. |
| P23 | (risolto con C2, IN PRODUZIONE dal 27/12/2026) Vecchio sistema di login ancora attivo | Eliminati `/api/auth/login`, `/register`, `/me` (ora rispondono la pagina statica: 405 in POST) e le funzioni `signJWT`/`verifyJWT`/`hashPassword`. `getAuthUser` verifica il token con Supabase (`/auth/v1/user`, ruolo da `profiles`, `deleted_at` rifiutato; header `X-Supabase-Token` o Bearer); `/api/refresh` e il pannello Admin lo usano. Provato: 14 test unitari, admin su staging ("Refresh avviato"), in produzione senza token e con token falso 403. **Resta (Nicola):** cancellare `JWT_SECRET` dal pannello Cloudflare (produzione e staging). Utenti rimasti nel KV (`user:*`, `user:list`): da cancellare quando si vuole (nessun codice li legge piu'). |
| P24 | Aggiornamento Wikidata salva 0 eventi | Scoperto il 27/12/2026 provando C2: `/api/refresh` parte (admin riconosciuto) ma `fetchWikidataEvents` (`functions/api/_wikidata.ts`) restituisce un elenco vuoto: `catch { return [] }` inghiotte l'errore. Succede anche in produzione (ultimo refresh 12/10/2026, count 0). Preesistente, non causato da C2. Da indagare nella fase funzionale (query SPARQL, User-Agent, timeout; loggare l'errore) = Fase 2 Wikidata. |
| P25 | Chiavi API legacy di Supabase ritirate all'inizio del 2027 | Il 28/12/2026 la dashboard Supabase avverte: le chiavi legacy (anon/service_role in formato JWT `eyJ...`) saranno ritirate all'inizio del 2027. Le usano: `SUPABASE_SERVICE_ROLE_KEY` (cancellazione account, `functions/api/auth/delete-account.ts`, che la manda anche come `Authorization: Bearer`), `SUPABASE_SERVICE_ROLE_KEY_STAGING` (setup utente di test in `staging-deploy.yml`) e le chiavi pubbliche `anon` (le nuove `sb_publishable_...` sono gia' in uso in produzione e staging). Da fare PRIMA della scadenza: passare alla chiave `sb_secret_...` (inviata solo come header `apikey`, verificando che le Admin API di auth la accettino), aggiornare Cloudflare e GitHub Secrets, provare su staging, poi in produzione. Verificare la data esatta nella documentazione Supabase. |
| P26 | Texture dei pianeti caricate da GitHub (master) | `CosmicScene.tsx` (riga ~80) carica le texture da `https://raw.githubusercontent.com/mrdoob/three.js/master/examples/textures/planets/`: dipende da un repository di terzi e dal ramo `master` (se il file cambia o sparisce, la scena si rompe; contenuto esterno non controllato). `public/textures/` contiene gia' alcune texture (ceres, jupiter, mars...). Da fare: copiare tutte le texture usate in `public/textures/` (verificando la licenza) e togliere l'URL esterno. |
| P27 | Pagina di prova pubblica | `public/mockup-bridge.html` (39 KB, un `<script>`) viene pubblicata in produzione e nessun codice la usa. Da rimuovere o spostare fuori da `public/` (dopo conferma di Nicola). |
| P28 | Errore `removeChild` allo smontaggio dell'app | 28/12/2026, staging, dopo logout/login: `Uncaught NotFoundError: Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node` (stack React: `unmount`). Possibili cause: Cesium (`viewer.destroy()`) che rimuove il contenitore che React sta gia' smontando, o l'estensione/traduzione del browser. Arriva a Sentry (utile per vedere se capita agli utenti). Da fare: riprodurre (logout con globo aperto), correggere in `GlobeView.tsx`; con le source map (P20) lo stack sarebbe leggibile. |
| P29 | Testo con entita' HTML non decodificate nella scheda | Nella descrizione breve dell'evento "Magna Grecia" compare `d&#039;Italia` e `[sull&#039;Italia]`: la sorgente (Wikipedia/Wikidata) restituisce `&#039;` e non viene decodificato (come gia' fatto per i titoli YouTube in A7). Da fare: decodificare le entita' nelle descrizioni mostrate in `InfoPanel`. Avviso minore del browser: il modulo di login non ha un campo username nascosto (`autocomplete`), da sistemare insieme. |
| P30 | **Pagina Privacy Policy** | Prima il link `/privacy` portava alla home (la pagina non esisteva). **Scritta il 30/12/2026** (`src/pages/PrivacyPage.tsx`, IT/EN, tabella dei trattamenti reali, destinatari, diritti; guida §3.5) **con dati del titolare SEGNAPOSTO** (`src/data/privacyController.ts`). Decisione di Nicola: non pubblicarla in produzione finche' non ha chiarito con avvocato giuslavorista e commercialista chi e' il titolare e se e come commercializzare (vedi memoria `project_commercialization_legal`). Garanzia nel codice: con segnaposto la pagina e' **nascosta in produzione** (rimanda alla home), visibile su staging con avviso di bozza; 9 test sulla regola. **Per pubblicare:** completare i dati del titolare, rileggere con un legale (punti nella guida §3.5), promuovere. |
| P31 | (risolto il 30/12/2026) Link di conferma email su `localhost:3000` | Causa: Site URL e Redirect URLs di Supabase non impostati. **Produzione** gia' corretta; **staging** corretto da Nicola e verificato dall'esterno (richiesta `GET /auth/v1/verify` con token finto: redirect al proprio dominio, e con un dominio non consentito ripiega sul Site URL corretto). Resta il possibile problema dei link consumati dagli antispam (P32). Guida: §3.3 "Site URL obbligatorio". |
| P32 | Link di conferma consumabile dagli antispam | Supabase manda un link `.../auth/v1/verify?token=...` che si apre con una richiesta GET: alcune caselle (Outlook/Hotmail Safe Links, antivirus aziendali) lo "visitano" prima dell'utente e il token monouso risulta gia' usato (`otp_expired`, e il login dice ancora "Controlla la tua email e conferma l'account"). Rimedio standard: modello email di Supabase con link alla nostra pagina (`{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=signup`) e verifica con `verifyOtp` nel browser (gli antispam non eseguono JavaScript). Da fare dopo aver chiarito se e' questo il caso; richiede rotta/pagina di conferma e modifica del template email (Authentication -> Email Templates). |
| P33 | Conservazione `access_logs` e Google Fonts | Emersi scrivendo la privacy policy (30/12/2026): (1) `access_logs` non ha una durata di conservazione ne' una cancellazione automatica (la policy riporta "[DA DEFINIRE]"): decidere (proposta 12 mesi) e aggiungere un lavoro `pg_cron` in una migrazione 007; (2) `index.html` carica i caratteri da `fonts.googleapis.com` / `fonts.gstatic.com`: il browser invia l'IP a Google (rischio GDPR noto): ospitare i caratteri in `public/fonts` e togliere i due domini da CSP e `preconnect`; (3) la colonna `ip_hash` di `access_logs` non e' mai valorizzata: eliminarla o usarla. |
| P9 | Chat: messaggio di attesa statico | Il testo in chat "Riprova tra N secondi" resta fisso; solo il banner sopra l'input fa il conto alla rovescia (segnalato da Nicola il 23/12). Possibile fix: togliere il numero dal messaggio in chat oppure aggiornarlo, valido per entrambi i 429 (per IP e ai_busy) |
| P8 | File locale non versionato | `docs/epoch-briefings-reference.html` risulta modificato in locale da prima: non va mai incluso nei commit senza che Nicola lo chieda |

### Azioni manuali (dashboard esterni)

Elenco completo e stato in memoria (`project_manual_actions.md`). Priorita' decisa da Nicola il 21/12/2026: **nessun piano a pagamento prima della commercializzazione**.

| Quando | Azioni |
|--------|--------|
| Ora, gratis | **A2** UptimeRobot (3 monitor; tiene sveglio anche Supabase). **A3a** restringere la chiave YouTube al referrer del sito |
| Rimandate fino alla commercializzazione | **C7** Groq a pagamento (**obbligatorio prima di incassare**: ToS del piano gratuito + limite 8.000 token/min per tutta l'organizzazione), **C3a** Supabase Pro, **C3b** progetto Supabase EU, **A6** dominio |
| Fatte | KV staging (21/12), binding Durable Object staging (21/12) e produzione (22/12) |

---

_Documento creato: Novembre 2026 — Nicola D'Amato con Claude Sonnet 4.6_
_Aggiornare questo documento al completamento di ogni item._
