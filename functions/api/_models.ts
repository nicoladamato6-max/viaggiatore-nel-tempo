// Registro unico dei modelli AI (G2).
//
// Perche': i modelli vengono ritirati (Workers AI: molti con errore 5028 nel 2026) e uno puo' non essere
// nemmeno disponibile nel piano in uso (5035). Gli id non devono stare sparsi nel codice: stanno QUI, in
// ordine di preferenza. Il codice prova i candidati nell'ordine e, se uno risulta ritirato/inesistente/non
// disponibile, lo mette in QUARANTENA per alcune ore e passa al successivo, senza riprovarlo a ogni richiesta.
//
// Regola: la lista contiene solo modelli APPROVATI (verificati con /api/ai-health su staging). Un modello
// nuovo entra nella lista con una modifica rivista da una persona, non in automatico.
//
// Errori transitori (429, timeout, 5xx) NON causano quarantena: non e' colpa del modello.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { RateLimiterNamespace } from './_shared';

export const MODELS = {
  // Groq (chat principale). Il primo e' quello usato di norma.
  // Verificati con /api/ai-health su staging il 25/12/2026. (llama-3.3-70b-versatile NON esiste per questo account:
  // risposta model_not_found, quindi non e' nel registro.)
  groq: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  // Workers AI (fallback), verificati su staging il 25/12/2026 nel piano Free. gpt-oss-120b e' lo stesso modello di Groq.
  workersAi: [
    '@cf/openai/gpt-oss-120b',
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    '@cf/mistralai/mistral-small-3.1-24b-instruct',
    '@cf/daily-co/phonellm-mini-alpha-2',
  ],
  anthropic: ['claude-haiku-5-5'],
  openai: ['gpt-4o-mini'],
} as const;

export interface ModelsEnv {
  AI?: { run: (model: string, opts: object) => Promise<any> };
  RATE_LIMITER?: RateLimiterNamespace;
  GROQ_MODEL?: string;                  // modello Groq da provare per primo (override senza deploy di codice)
  AI_FALLBACK_MODEL?: string;           // modello Workers AI da provare per primo
  AI_MODEL_QUARANTINE_HOURS?: string;   // durata della quarantena (default 6)
  AI_FALLBACK_TIMEOUT_MS?: string;      // tempo massimo totale per il fallback Workers AI (default 30000)
}

// ── Classificazione degli errori ──────────────────────────────────────────────

const GONE_GROQ = /\bGroq (?:404|410)\b|model_not_found|model_decommissioned|decommissioned|no longer supported|does not exist/i;
const GONE_WORKERS_AI = /\b(?:5028|5007|5035)\b|deprecated|no such model|not available on the Workers Free plan/i;

/** true se l'errore dice che il MODELLO non e' piu' utilizzabile (e non un problema passeggero). */
export function isModelGone(provider: 'groq' | 'workers-ai', err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (provider === 'groq' ? GONE_GROQ : GONE_WORKERS_AI).test(msg);
}

// ── Quarantena (memoria condivisa nel Durable Object 'model-health') ──────────

let cache: { at: number; blocked: Map<string, string> } | null = null;   // per isolate, vale 60 s
const CACHE_MS = 60_000;

/** Azzera la memoria temporanea della quarantena (usata dai test). */
export function resetModelCache(): void { cache = null; }

async function healthCall(env: ModelsEnv, path: string, init?: RequestInit): Promise<Response | null> {
  if (!env.RATE_LIMITER) return null;
  try {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName('model-health'));
    return await stub.fetch(`https://rate-limiter${path}`, { signal: AbortSignal.timeout(1500), ...init });
  } catch (e) {
    console.error(`[models] errore Durable Object — fail-open: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** id dei modelli attualmente in quarantena, con il motivo. Fail-open: in caso di errore = nessuno. */
export async function blockedModels(env: ModelsEnv): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.blocked;
  const res = await healthCall(env, '/models/state');
  const blocked = new Map<string, string>();
  if (res?.ok) {
    try {
      const j = await res.json() as { blocked?: Array<{ id: string; reason: string }> };
      for (const b of j.blocked ?? []) blocked.set(b.id, b.reason);
    } catch { /* ignora */ }
  }
  cache = { at: Date.now(), blocked };
  return blocked;
}

export async function blockModel(env: ModelsEnv, id: string, reason: string): Promise<void> {
  const hours = Math.max(0.1, parseFloat(env.AI_MODEL_QUARANTINE_HOURS ?? '6') || 6);
  console.error(`[models] QUARANTENA ${id} per ${hours} h — ${reason.slice(0, 200)}`);
  if (cache) cache.blocked.set(id, reason.slice(0, 200));
  await healthCall(env, '/models/block', { method: 'POST', body: JSON.stringify({ id, reason: reason.slice(0, 200), ttlMs: hours * 3600_000 }) });
}

export async function clearModel(env: ModelsEnv, id: string): Promise<void> {
  if (cache) cache.blocked.delete(id);
  await healthCall(env, '/models/clear', { method: 'POST', body: JSON.stringify({ id }) });
}

/** Candidati in ordine: preferito (se indicato), poi il registro, senza duplicati e senza quelli in quarantena.
 *  Se sono TUTTI in quarantena si prova comunque l'intera lista: meglio un tentativo che nessuna risposta. */
export async function candidateModels(env: ModelsEnv, registry: readonly string[], preferred?: string): Promise<string[]> {
  const all = [...new Set([preferred?.trim(), ...registry].filter((m): m is string => !!m))];
  const blocked = await blockedModels(env);
  const ok = all.filter(m => !blocked.has(m));
  return ok.length ? ok : all;
}

// ── Workers AI ────────────────────────────────────────────────────────────────

/** I modelli Workers AI rispondono in formati diversi: { response } oppure stile OpenAI { choices[0].message.content }. */
export function cfText(r: any): string {
  if (typeof r?.response === 'string') return r.response;
  if (typeof r?.generated_text === 'string') return r.generated_text;
  const c = r?.choices?.[0]?.message?.content;
  return typeof c === 'string' ? c : '';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${ms} ms`)), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

/** Esegue una chat su Workers AI provando i candidati in ordine, con un tempo massimo totale. */
export async function runWorkersAI(
  env: ModelsEnv,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  onModel?: (m: string) => void,
): Promise<string> {
  if (!env.AI) throw new Error('AI binding not configured');
  const totalMs = Math.max(1000, parseInt(env.AI_FALLBACK_TIMEOUT_MS ?? '30000', 10) || 30000);
  const deadline = Date.now() + totalMs;
  const models = await candidateModels(env, MODELS.workersAi, env.AI_FALLBACK_MODEL);
  let lastErr: unknown = new Error('nessun modello Workers AI configurato');
  for (const m of models) {
    const left = deadline - Date.now();
    if (left < 500) break;
    try {
      const result = await withTimeout(env.AI.run(m, { messages, max_tokens: maxTokens }), left);
      const text = cfText(result).trim();
      if (!text) throw new Error('risposta vuota');
      onModel?.(m);
      return text;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[models] Workers AI ${m} non utilizzabile: ${msg.slice(0, 160)}`);
      if (isModelGone('workers-ai', e)) await blockModel(env, m, msg);
    }
  }
  throw lastErr;
}
