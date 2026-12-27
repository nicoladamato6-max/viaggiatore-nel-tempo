// Shared utilities for Cloudflare Pages Functions

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Env {
  VIAGGIATORE_KV: any;   // KVNamespace — injected by Cloudflare binding
  SUPABASE_URL?: string;             // verifica dei token utente (Supabase Auth)
  SUPABASE_ANON_KEY?: string;
  VITE_SUPABASE_URL?: string;        // fallback: gia' presente come variabile CF Pages
  VITE_SUPABASE_ANON_KEY?: string;
  RL_EVENTS?: string;    // Rate limit soglia /api/events (default: 60 req/min)
  RATE_LIMITER?: RateLimiterNamespace;  // Durable Object binding (rate limiting)
}

// ── Response helpers ──────────────────────────────────────────────────────────

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

// ── Auth extraction ───────────────────────────────────────────────────────────
// Un solo sistema di autenticazione: Supabase Auth. Il token dell'utente (JWT di Supabase, scadenza breve,
// revocabile con il logout) viene verificato chiedendolo a Supabase (/auth/v1/user), che regge sia le chiavi
// HS256 sia quelle ECC; il ruolo si legge da `profiles` con lo STESSO token, quindi la RLS permette di vedere
// solo la propria riga (non servono chiavi segrete nel server). Account in cancellazione (`deleted_at`): rifiutato.

export interface AuthUser {
  sub: string;
  email: string | null;
  role: 'admin' | 'user';
}

export async function getAuthUser(request: Request, env: Env): Promise<AuthUser | null> {
  // Header X-Supabase-Token come negli altri endpoint (su staging Authorization e' occupato dalla Basic Auth);
  // in alternativa Authorization: Bearer.
  const auth  = request.headers.get('Authorization') ?? '';
  const token = (request.headers.get('X-Supabase-Token') ?? (auth.startsWith('Bearer ') ? auth.slice(7) : '')).trim();
  const url   = (env.SUPABASE_URL ?? env.VITE_SUPABASE_URL ?? '').trim();
  const anon  = (env.SUPABASE_ANON_KEY ?? env.VITE_SUPABASE_ANON_KEY ?? '').trim();
  if (!token) return null;
  if (!url || !anon) {
    console.error('[auth] SUPABASE_URL / SUPABASE_ANON_KEY non configurati — nessun utente verificabile');
    return null;
  }
  try {
    const headers = { apikey: anon, Authorization: `Bearer ${token}` };
    const userRes = await fetch(`${url}/auth/v1/user`, { headers, signal: AbortSignal.timeout(5000) });
    if (!userRes.ok) return null;
    const user = await userRes.json() as { id?: unknown; email?: unknown };
    if (typeof user.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(user.id)) return null;

    const profRes = await fetch(
      `${url}/rest/v1/profiles?select=role,deleted_at&id=eq.${user.id}`,
      { headers, signal: AbortSignal.timeout(5000) },
    );
    if (!profRes.ok) return null;
    const rows = await profRes.json() as Array<{ role?: unknown; deleted_at?: unknown }>;
    const profile = rows[0];
    if (!profile || profile.deleted_at) return null;
    return {
      sub:   user.id,
      email: typeof user.email === 'string' ? user.email : null,
      role:  profile.role === 'admin' ? 'admin' : 'user',
    };
  } catch (err) {
    console.error('[auth] verifica token fallita:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

// ── Rate limiting (contatore atomico in un Durable Object) ────────────────────
// Returns a 429 Response if the limit is exceeded, null otherwise.
// Un Durable Object per coppia (IP, endpoint) — vedi workers/rate-limiter.
// Il DO è atomico: nessuna race sulle raffiche, a differenza del vecchio contatore KV
// (eventually consistent, max 1 scrittura/s per chiave → eccezioni sotto raffica).
//
// Fail-open: se il binding RATE_LIMITER manca o il DO non risponde, la richiesta passa
// (e l'errore va nei log). Un guasto del limiter non deve mai fermare il sito.
// Gli ultimi 100 eventi di abuso restano in KV (rl:abuse_events), best-effort.

export interface RateLimiterNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(url: string, init?: RequestInit): Promise<Response> };
}

interface RateLimitEnv {
  RATE_LIMITER?: RateLimiterNamespace;
  VIAGGIATORE_KV?: any;
}

export async function checkRateLimit(
  request: Request,
  endpoint: string,
  env: RateLimitEnv,
  limit: number,
  windowSeconds: number,
): Promise<Response | null> {
  if (!env.RATE_LIMITER) {
    console.error('[rate-limit] binding RATE_LIMITER non configurato — rate limiting DISATTIVATO');
    return null;
  }
  const ip = request.headers.get('CF-Connecting-IP') ?? request.headers.get('X-Forwarded-For') ?? 'unknown';

  let verdict: { allowed: boolean; count: number; retryAfter: number };
  try {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${ip}:${endpoint}`));
    const res  = await stub.fetch(`https://rate-limiter/hit?limit=${limit}&window=${windowSeconds}`);
    if (!res.ok) throw new Error(`DO HTTP ${res.status}`);
    verdict = await res.json() as typeof verdict;
  } catch (e) {
    console.error(`[rate-limit] errore Durable Object — fail-open: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }

  if (verdict.allowed) return null;

  if (env.VIAGGIATORE_KV) {
    try {
      const abuseKey = 'rl:abuse_events';
      const existing = JSON.parse(await env.VIAGGIATORE_KV.get(abuseKey) ?? '[]') as unknown[];
      existing.push({ ip, endpoint, timestamp: new Date().toISOString() });
      await env.VIAGGIATORE_KV.put(abuseKey, JSON.stringify(existing.slice(-100)), { expirationTtl: 86400 });
    } catch { /* non-fatal */ }
  }
  console.warn(`[rate-limit] blocked ${ip} on ${endpoint} (count: ${verdict.count})`);
  return new Response(JSON.stringify({
    error:      'rate_limit_exceeded',
    message:    'Troppe richieste. Riprova tra qualche minuto.',
    retryAfter: verdict.retryAfter,
    endpoint,
  }), {
    status: 429,
    headers: {
      'Content-Type':                 'application/json',
      'Access-Control-Allow-Origin':  '*',
      'Retry-After':                  String(verdict.retryAfter),
    },
  });
}

// ── Metering consumo AI per utente (C6) ───────────────────────────────────────
// Misura (e, se configurato, limita) l'uso mensile dell'AI per utente chiamando la
// funzione Postgres consume_ai_quota() di Supabase con il token DELL'UTENTE: e' Supabase
// a verificare il token e a identificare l'utente, quindi qui non servono ne' segreti
// ne' il JWT custom. Il token arriva nell'header X-Supabase-Token (NON in Authorization:
// su staging un Bearer sostituirebbe le credenziali Basic e il middleware risponderebbe 401).
//
// Comportamento:
//  - limit = 0 (default): solo misurazione, nessun blocco, anche per chi non ha token.
//  - limit > 0: serve un token valido (altrimenti 'auth_required'); a quota esaurita 'exceeded'.
//  - Qualsiasi errore infrastrutturale (Supabase giu', migrazione mancante, variabili assenti)
//    e' fail-open: la richiesta passa e l'errore va nei log.

export interface AiUsage { used: number; limit: number }
export type MeterResult =
  | { kind: 'ok'; usage?: AiUsage }
  | { kind: 'exceeded'; usage: AiUsage }
  | { kind: 'auth_required' };

export interface MeterEnv {
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  VITE_SUPABASE_URL?: string;        // fallback: gia' presente come variabile CF Pages
  VITE_SUPABASE_ANON_KEY?: string;
}

/** Ruolo dichiarato nel payload del JWT (senza verificarlo: la verifica la fa Supabase). null se non e' un JWT. */
function jwtRole(token: string): string | null {
  try {
    const p = token.split('.')[1];
    if (!p) return null;
    const json = atob(p.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(p.length / 4) * 4, '='));
    const role = (JSON.parse(json) as { role?: unknown }).role;
    return typeof role === 'string' ? role : null;
  } catch { return null; }
}

/** true se un 401/403 di Supabase dipende dal TOKEN DELL'UTENTE e quindi la chat richiede un nuovo accesso.
 *  - JWT scaduto o non valido (PGRST301/PGRST303, bad_jwt, "JWT expired"): problema dell'utente.
 *  - 42501 "permission denied": problema dell'utente se il token NON dichiara il ruolo "authenticated" (chiave pubblica usata
 *    come token, token anonimo: chi non ha fatto login non deve passare); se lo dichiara, manca un permesso alla funzione: configurazione.
 *  - Tutto il resto ("Invalid API key" = chiave pubblica sbagliata nel server, ecc.): configurazione, non si blocca nessuno (fail-open + log). */
export function isUserTokenProblem(body: string, token = ''): boolean {
  if (/PGRST30[13]|bad_jwt|\bjwt\b|token is expired|invalid token/i.test(body)) return true;
  if (/42501|permission denied/i.test(body)) return jwtRole(token) !== 'authenticated';
  return false;
}

export async function meterAiUsage(
  request: Request,
  env: MeterEnv,
  kind: 'chat' | 'analysis',
  limit: number,
): Promise<MeterResult> {
  const enforce = kind === 'chat' && limit > 0;
  const url  = (env.SUPABASE_URL ?? env.VITE_SUPABASE_URL ?? '').trim();
  const anon = (env.SUPABASE_ANON_KEY ?? env.VITE_SUPABASE_ANON_KEY ?? '').trim();
  if (!url || !anon) {
    console.error('[ai-usage] SUPABASE_URL / SUPABASE_ANON_KEY non configurati — metering DISATTIVATO');
    return { kind: 'ok' };
  }

  const token = (request.headers.get('X-Supabase-Token') ?? '').trim();
  if (!token) return enforce ? { kind: 'auth_required' } : { kind: 'ok' };

  try {
    const res = await fetch(`${url}/rest/v1/rpc/consume_ai_quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ p_kind: kind, p_limit: enforce ? limit : 0 }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      // P13: 401/403 non significano sempre "token dell'utente non valido". Se la colpa e' della configurazione
      // (chiave pubblica sbagliata, permessi della funzione) bloccare la chat per tutti sarebbe un danno: fail-open + log.
      if ((res.status === 401 || res.status === 403) && isUserTokenProblem(body, token)) return enforce ? { kind: 'auth_required' } : { kind: 'ok' };
      throw new Error(`Supabase RPC HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const rows = await res.json() as Array<{ used: number; allowed: boolean; chat_used?: number; exempt?: boolean }>;
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row) throw new Error('risposta RPC vuota');
    // usage = chat usate nel mese + limite configurato (anche dopo un'analisi, per il contatore del pannello).
    // Con la vecchia versione della funzione (senza chat_used) il contatore compare solo dopo una chat.
    const chatUsed = kind === 'chat' ? row.used : row.chat_used;
    const usage: AiUsage | undefined = chatUsed === undefined ? undefined : { used: chatUsed, limit: row.exempt === true ? 0 : Math.max(0, limit) };   // admin: nessun badge
    if (!row.allowed) return { kind: 'exceeded', usage: usage ?? { used: row.used, limit } };
    return { kind: 'ok', usage };
  } catch (e) {
    console.error(`[ai-usage] errore metering — fail-open: ${e instanceof Error ? e.message : String(e)}`);
    return { kind: 'ok' };
  }
}

/** Primo istante del mese successivo (UTC): quando si azzera la quota mensile. */
export function nextQuotaReset(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

// ── Budget globale dei token Groq (G1) ────────────────────────────────────────
// Un contatore globale nel Durable Object (istanza "groq-budget", vedi workers/rate-limiter/src/bucket.ts)
// prevede quando Groq avra' di nuovo token disponibili. Prima di ogni chiamata a Groq la Function
// "prenota" i token: parte subito, oppure attende in coda (fino a GROQ_MAX_QUEUE_MS), oppure viene
// rifiutata in anticipo con l'attesa esatta (senza mandare a Groq una richiesta destinata a fallire).
//
// Fail-open: se il contatore non risponde o il binding manca, si chiama Groq come prima.
// Interruttore: GROQ_BUDGET=0 spegne tutto.

export type BudgetKind = 'chat' | 'analysis';
export type BudgetTicket =
  | { ok: true; delayMs: number; reserved: number; level?: number; cap?: number }
  | { ok: false; retryAfterMs: number; level?: number; cap?: number };

export interface GroqBudgetEnv {
  RATE_LIMITER?: RateLimiterNamespace;
  GROQ_BUDGET?: string;          // '0' = disattivato
  GROQ_TPM?: string;             // capacita' iniziale in token/minuto (default 8000, poi appresa dagli header di Groq)
  GROQ_MAX_QUEUE_MS?: string;    // attesa massima in coda (default 4000)
}

async function budgetCall(env: GroqBudgetEnv, path: string, init?: RequestInit): Promise<Response | null> {
  if (!env.RATE_LIMITER || env.GROQ_BUDGET === '0') return null;
  try {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName('groq-budget'));
    return await stub.fetch(`https://rate-limiter${path}`, { signal: AbortSignal.timeout(1500), ...init });
  } catch (e) {
    console.error(`[groq-budget] errore Durable Object — fail-open: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Chiede un posto per una chiamata a Groq. null = budget non disponibile: procedere senza. */
export async function groqBudgetAcquire(env: GroqBudgetEnv, kind: BudgetKind): Promise<BudgetTicket | null> {
  const cap = Math.max(0, parseInt(env.GROQ_TPM ?? '', 10) || 0);
  const max = Math.max(0, parseInt(env.GROQ_MAX_QUEUE_MS ?? '4000', 10) || 0);
  const res = await budgetCall(env, `/budget/acquire?kind=${kind}&max=${max}${cap ? `&cap=${cap}` : ''}`, { method: 'POST' });
  if (!res || !res.ok) return null;
  try { return await res.json() as BudgetTicket; } catch { return null; }
}

/** Comunica i token realmente usati (o il rimborso se la chiamata e' fallita) e gli header di Groq. */
export async function groqBudgetSettle(env: GroqBudgetEnv, p: {
  kind: BudgetKind; reserved: number; actual?: number; limit?: number; remaining?: number;
}): Promise<void> {
  await budgetCall(env, '/budget/settle', { method: 'POST', body: JSON.stringify(p) });
}

/** Groq ha risposto 429: allinea il contatore all'attesa che ha indicato. */
export async function groqBudgetLimited(env: GroqBudgetEnv, kind: BudgetKind, retryAfterMs: number): Promise<void> {
  await budgetCall(env, `/budget/limited?kind=${kind}`, { method: 'POST', body: JSON.stringify({ retryAfterMs }) });
}
