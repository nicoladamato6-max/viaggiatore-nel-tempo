// Shared utilities for Cloudflare Pages Functions

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Env {
  VIAGGIATORE_KV: any;   // KVNamespace — injected by Cloudflare binding
  JWT_SECRET: string;
  RL_EVENTS?: string;    // Rate limit soglia /api/events (default: 60 req/min)
  RATE_LIMITER?: RateLimiterNamespace;  // Durable Object binding (rate limiting)
}

// ── Base64-url helpers (UTF-8 safe) ──────────────────────────────────────────

function objToB64url(obj: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlToObj(s: string): Record<string, unknown> {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - pad.length % 4) % 4;
  const bin = atob(pad + '='.repeat(padding));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

// ── HMAC-SHA256 ───────────────────────────────────────────────────────────────

async function hmac(data: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// ── JWT ───────────────────────────────────────────────────────────────────────

export async function signJWT(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = objToB64url({ alg: 'HS256', typ: 'JWT' });
  const body   = objToB64url({
    ...payload,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 30 * 24 * 3600, // 30 days
  });
  const sig = await hmac(`${header}.${body}`, secret);
  return `${header}.${body}.${sig}`;
}

export async function verifyJWT(token: string, secret: string): Promise<Record<string, unknown> | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const expected = await hmac(`${parts[0]}.${parts[1]}`, secret);
    if (expected !== parts[2]) return null;
    const payload = b64urlToObj(parts[1]);
    if ((payload.exp as number) < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ── Password hashing (PBKDF2) ─────────────────────────────────────────────────

export async function hashPassword(password: string, salt: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100_000, hash: 'SHA-256' },
    key, 256,
  );
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

// ── Response helpers ──────────────────────────────────────────────────────────

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

// ── Auth extraction ───────────────────────────────────────────────────────────

export async function getAuthUser(request: Request, env: Env): Promise<Record<string, unknown> | null> {
  const auth  = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || !env.JWT_SECRET) return null;
  return verifyJWT(token, env.JWT_SECRET);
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
  get(id: unknown): { fetch(url: string): Promise<Response> };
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
