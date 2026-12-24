// Budget globale dei token Groq (G1) — logica pura, senza dipendenze dal runtime Workers,
// così si puo' testare da sola.
//
// Modello: Groq applica un limite di token al minuto (TPM) come un SECCHIO CHE SI RIEMPIE IN
// CONTINUO a limite/60 token al secondo. Verifica sui numeri reali di un suo errore:
// "Limit 8000, Used 6748, Requested 2118, try again in 6.495s"
//   -> (6748 + 2118 - 8000) / (8000 / 60) = 6.495 s.
// Quindi si puo' prevedere con precisione quando una richiesta potra' passare.
//
// Ogni richiesta PRENOTA i token stimati (media appresa per tipo di chiamata). Se il secchio non
// basta, la richiesta riceve un ritardo (coda ordinata: il livello puo' scendere sotto zero) oppure
// viene rifiutata se l'attesa supera il massimo. A risposta ricevuta si regola con i token reali.

export type Kind = 'chat' | 'analysis';

export interface BucketState {
  level: number;                       // token disponibili ora (puo' essere negativo = richieste in coda)
  ts: number;                          // ultimo aggiornamento (ms)
  cap: number;                         // capacita' = limite TPM
  avg: Record<Kind, number>;           // token medi per chiamata, appresi dalle risposte reali
  limitSeen?: number;                  // ultimo x-ratelimit-limit-tokens visto
  remainingSeen?: number;              // ultimo x-ratelimit-remaining-tokens visto
}

export const DEFAULT_CAP = 8000;
// Token realmente usati da una chiamata (osservati su staging: ~1150-1200). Groq pero' per AMMETTERE la
// richiesta ne vuole di piu' (nei suoi errori 'Requested' era 1500-2100) e poi addebita solo quelli usati:
// si prenota media * ADMISSION_FACTOR e a risposta ricevuta si rimborsa la differenza.
export const DEFAULT_AVG: Record<Kind, number> = { chat: 1200, analysis: 1300 };
export const ADMISSION_FACTOR = 1.5;

export function newState(now: number, cap = DEFAULT_CAP): BucketState {
  return { level: cap, ts: now, cap, avg: { ...DEFAULT_AVG } };
}

const ratePerMs = (s: BucketState) => s.cap / 60000;

/** Token da avere disponibili per far partire una chiamata di questo tipo. */
export const admission = (s: BucketState, kind: Kind): number =>
  Math.min(s.cap, Math.max(1, Math.round(s.avg[kind] * ADMISSION_FACTOR)));

export function refill(s: BucketState, now: number): void {
  if (now > s.ts) s.level = Math.min(s.cap, s.level + (now - s.ts) * ratePerMs(s));
  s.ts = now;
}

export type Acquire =
  | { ok: true; delayMs: number; reserved: number }
  | { ok: false; retryAfterMs: number };

/** Prenota i token stimati per una chiamata. delayMs > 0 = va tenuta in coda per quel tempo. */
export function acquire(s: BucketState, now: number, kind: Kind, maxWaitMs: number): Acquire {
  refill(s, now);
  const need = admission(s, kind);
  if (s.level >= need) {
    s.level -= need;
    return { ok: true, delayMs: 0, reserved: need };
  }
  const delayMs = Math.ceil((need - s.level) / ratePerMs(s));
  if (delayMs > maxWaitMs) return { ok: false, retryAfterMs: delayMs };
  s.level -= need;                      // prenota comunque: le richieste successive vanno dopo questa
  return { ok: true, delayMs, reserved: need };
}

export interface Settle {
  kind: Kind;
  reserved: number;
  actual?: number;                      // token realmente usati (usage.total_tokens); assente = chiamata fallita
  limit?: number;                       // x-ratelimit-limit-tokens
  remaining?: number;                   // x-ratelimit-remaining-tokens
}

/** Regola il budget con i dati reali di una risposta (o rimborsa se la chiamata e' fallita). */
export function settle(s: BucketState, now: number, p: Settle): void {
  refill(s, now);
  if (p.limit && p.limit > 0 && p.limit !== s.cap) {
    s.cap = p.limit;
    s.level = Math.min(s.level, s.cap);
  }
  if (p.actual === undefined) {
    s.level = Math.min(s.cap, s.level + p.reserved);       // rimborso
  } else {
    s.level = Math.min(s.cap, s.level + p.reserved - p.actual);
    const a = Math.min(s.cap, Math.max(300, p.actual));
    s.avg[p.kind] = Math.round(s.avg[p.kind] * 0.8 + a * 0.2);
  }
  if (p.limit) s.limitSeen = p.limit;
  if (p.remaining !== undefined) {
    s.remainingSeen = p.remaining;
    // La verita' di Groq vale solo al ribasso: altri ambienti con la stessa chiave possono aver
    // consumato token che qui non vediamo.
    s.level = Math.min(s.level, p.remaining);
  }
}

/** Groq ha risposto 429 e ha detto "riprova tra retryAfterMs": allinea il secchio alla realta'. */
export function limited(s: BucketState, now: number, kind: Kind, retryAfterMs: number): void {
  refill(s, now);
  s.level = Math.min(s.level, admission(s, kind) - retryAfterMs * ratePerMs(s));
}
