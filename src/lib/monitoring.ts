// Monitoraggio errori (A9): logica PURA, senza dipendere da Sentry, per poterla collaudare.
//
// Principi (GDPR / minimizzazione dei dati): si inviano solo informazioni tecniche sull'errore (messaggio, stack, browser, pagina).
// Mai email, token, cookie, query string degli URL, ne' identificativi dell'utente. Il ripulitore agisce PRIMA dell'invio.

export type AppEnvironment = 'production' | 'staging' | 'development';

/** Ambiente dal nome host: localhost = sviluppo (Sentry spento); host che iniziano per "test-" = staging; tutto il resto produzione. */
export function detectEnvironment(hostname: string): AppEnvironment {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.local')) return 'development';
  if (h.startsWith('test-') || h.includes('.test-')) return 'staging';
  return 'production';
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KEYISH = /\b(?:sb_publishable|sb_secret|AIza|gsk_|sk-)[A-Za-z0-9_-]{8,}/g;

/** Toglie da un testo email, token e chiavi. */
export function scrubText(text: string): string {
  return text.replace(JWT, '[token]').replace(BEARER, 'Bearer [token]').replace(KEYISH, '[chiave]').replace(EMAIL, '[email]');
}

/** URL senza query string e senza hash (restano origine e percorso). Se non e' un URL valido, si ripulisce solo il testo. */
export function scrubUrl(url: string): string {
  try {
    const u = new URL(url, 'https://placeholder.invalid');
    const base = url.startsWith('http') ? `${u.origin}${u.pathname}` : u.pathname;
    return scrubText(base);
  } catch {
    return scrubText(url.split(/[?#]/)[0]);
  }
}

/** Rumore che consumerebbe la quota gratuita senza dire nulla di utile. */
const NOISE = [
  /ResizeObserver loop (limit exceeded|completed with undelivered notifications)/i,
  /Non-Error promise rejection captured/i,
  /^Script error\.?$/i,
];
export const DENY_URLS: RegExp[] = [/^chrome-extension:/i, /^moz-extension:/i, /^safari-(web-)?extension:/i, /^webkit-masked-url:/i];

export interface LooseEvent {
  message?: string;
  user?: unknown;
  request?: { url?: string; headers?: unknown; cookies?: unknown; query_string?: unknown; data?: unknown };
  exception?: { values?: Array<{ value?: string; type?: string }> };
  breadcrumbs?: Array<Record<string, unknown>>;
  extra?: unknown;
  contexts?: Record<string, unknown>;
  [k: string]: unknown;
}

export function isNoise(event: LooseEvent): boolean {
  const texts = [event.message, ...(event.exception?.values ?? []).map(v => v.value)].filter((t): t is string => typeof t === 'string');
  return texts.some(t => NOISE.some(rx => rx.test(t)));
}

export interface LooseBreadcrumb { category?: string; message?: string; data?: Record<string, unknown>; [k: string]: unknown }

/** Breadcrumb ripulito oppure null (scartato). Console e chiamate di autenticazione non si conservano. */
export function scrubBreadcrumb(b: LooseBreadcrumb): LooseBreadcrumb | null {
  if (b.category === 'console') return null;
  const url = typeof b.data?.url === 'string' ? b.data.url : undefined;
  if ((b.category === 'fetch' || b.category === 'xhr') && url) {
    if (/\/auth\/v1\//.test(url) || /\/api\/auth\//.test(url)) return null;
    return { ...b, data: { ...b.data, url: scrubUrl(url) } };
  }
  if (b.category === 'navigation' && b.data) {
    const d: Record<string, unknown> = { ...b.data };
    for (const k of ['from', 'to']) if (typeof d[k] === 'string') d[k] = scrubUrl(d[k] as string);
    return { ...b, data: d };
  }
  return typeof b.message === 'string' ? { ...b, message: scrubText(b.message) } : b;
}

/** Evento ripulito: niente utente, cookie, intestazioni ne' dati della richiesta; URL senza query; testi senza email/token. */
export function scrubEvent<T extends LooseEvent>(event: T): T {
  const e: LooseEvent = { ...event };
  delete e.user;
  delete e.extra;
  if (e.request) {
    const r = { ...e.request };
    delete r.cookies; delete r.headers; delete r.query_string; delete r.data;
    if (typeof r.url === 'string') r.url = scrubUrl(r.url);
    e.request = r;
  }
  if (typeof e.message === 'string') e.message = scrubText(e.message);
  if (e.exception?.values) e.exception = { ...e.exception, values: e.exception.values.map(v => (typeof v.value === 'string' ? { ...v, value: scrubText(v.value) } : v)) };
  if (e.breadcrumbs) e.breadcrumbs = e.breadcrumbs.map(b => scrubBreadcrumb(b as LooseBreadcrumb)).filter((b): b is LooseBreadcrumb => b !== null);
  return e as T;
}

/** Tetto agli eventi per sessione di pagina: un errore in un ciclo non deve bruciare i 5.000/mese del piano gratuito. */
export function makeEventLimiter(max: number): () => boolean {
  let sent = 0;
  return () => (sent < max ? (sent++, true) : false);
}
