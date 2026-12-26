// Cache delle risposte di /api/entity-media (A1): funzioni pure, senza rete, per poterle collaudare.
//
// Perche': ogni apertura del pannello di una entita' interroga 8 sorgenti esterne, tra cui YouTube (100 unita' di quota per ricerca,
// 10.000 al giorno = ~100 ricerche). Le stesse entita' (Colosseo, Leonardo...) vengono aperte di continuo: la risposta si tiene
// per qualche ora e si riusa.
//
// Si usa la Cache API di Cloudflare (nessun limite di scritture, a differenza di KV: 1.000 scritture/giorno nel piano gratuito,
// condivise con l'aggiornamento degli eventi) e la chiave e' normalizzata per non moltiplicare le voci.

const MAX_TITLE = 200;
const DEFAULT_TTL = 86400;      // 24 ore
const DEGRADED_TTL = 3600;      // 1 ora se manca YouTube (quota esaurita o nessun risultato)

/** Titolo normalizzato (minuscolo, spazi singoli) oppure null se vuoto o troppo lungo per essere una entita' reale. */
export function normalizeTitle(title: string): string | null {
  const t = title.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
  return t && t.length <= MAX_TITLE ? t : null;
}

/** Lingua valida (it, en, pt-br...) oppure 'it'. Serve a non creare voci di cache con valori arbitrari. */
export function normalizeLocale(locale: string): string {
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(locale) ? locale.toLowerCase() : 'it';
}

/** Richiesta usata come chiave nella Cache API (l'host e' fittizio: conta solo l'URL). null = non memorizzabile. */
export function cacheRequestFor(locale: string, title: string): Request | null {
  const t = normalizeTitle(title);
  if (!t) return null;
  return new Request(`https://entity-media-cache.invalid/v2/${normalizeLocale(locale)}/${encodeURIComponent(t)}`);
}

/** Durata base in secondi da MEDIA_CACHE_TTL: vuota = 24 h, 0 = cache spenta, valore non valido = 24 h. */
export function baseTtl(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TTL;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_TTL;
}

/** Quanto tenere in cache una risposta. 0 = non memorizzare.
 *  - nessun elemento: probabilmente un guasto delle sorgenti, non si memorizza;
 *  - YouTube configurato ma senza risultati: risposta "degradata" (quota esaurita o nessun video), al massimo 1 ora. */
export function ttlFor(base: number, itemCount: number, youtubeConfigured: boolean, youtubeCount: number): number {
  if (base <= 0 || itemCount === 0) return 0;
  if (youtubeConfigured && youtubeCount === 0) return Math.min(base, DEGRADED_TTL);
  return base;
}
