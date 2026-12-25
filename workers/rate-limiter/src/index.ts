// Worker "rate-limiter" — ospita il Durable Object RateLimiter.
//
// Un'istanza del DO per coppia (IP, endpoint). Un DO processa una richiesta alla
// volta, quindi il contatore è atomico (a differenza di KV, che è eventually
// consistent e limita le scritture a 1/s per chiave).
//
// Protocollo (chiamato dalle Pages Functions via stub.fetch):
//   GET /hit?limit=20&window=60
//   → 200 { allowed: boolean, count: number, limit: number, retryAfter: number }
//
// Finestra fissa allineata all'orologio: retryAfter = secondi reali alla fine
// della finestra corrente (non l'intera durata della finestra).
//
// Budget Groq (G1): la STESSA classe ospita anche un'istanza globale (nome "groq-budget") che tiene il
// secchio dei token Groq, vedi bucket.ts. Rotte POST /budget/acquire, /budget/settle, /budget/limited e
// GET /budget/state. Il secchio vive in memoria: se l'istanza viene scaricata riparte pieno, ed e'
// corretto perche' anche quello di Groq si riempie in un minuto. Nessun alarm: non si auto-cancella.
//
// Quarantena modelli AI (G2): istanza globale "model-health", rotte GET /models/state, POST /models/block e
// /models/clear. Elenca i modelli ritirati/non disponibili, con scadenza. Solo in memoria: se l'istanza viene
// scaricata la quarantena si perde e il modello viene ri-rilevato al primo errore (costo trascurabile).
//
// Pulizia (solo contatori per IP): ogni istanza programma un alarm a fine finestra + margine e poi
// cancella il proprio storage, così gli IP inattivi non occupano spazio.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { newState, acquire, settle, limited, DEFAULT_CAP, type BucketState, type Kind, type Settle } from './bucket';

interface WindowState {
  win:   number;   // indice della finestra corrente
  count: number;   // richieste già contate nella finestra
}

export class RateLimiter {
  private state: any;   // DurableObjectState
  private bucket?: BucketState;   // solo per l'istanza 'groq-budget'
  private blocked = new Map<string, { until: number; reason: string }>();   // solo per l'istanza 'model-health'

  constructor(state: any, _env: unknown) {
    this.state = state;
  }

  private async budget(request: Request, url: URL): Promise<Response> {
    const now = Date.now();
    const kind: Kind = url.searchParams.get('kind') === 'analysis' ? 'analysis' : 'chat';
    if (!this.bucket) {
      const cap = parseInt(url.searchParams.get('cap') ?? '', 10);
      this.bucket = newState(now, cap > 0 ? cap : DEFAULT_CAP);
    }
    const b = this.bucket;
    if (url.pathname === '/budget/acquire') {
      const max = Math.max(0, parseInt(url.searchParams.get('max') ?? '4000', 10) || 0);
      return Response.json({ ...acquire(b, now, kind, max), level: Math.round(b.level), cap: b.cap });
    }
    if (url.pathname === '/budget/settle') {
      settle(b, now, await request.json() as Settle);
      return Response.json({ ok: true, level: Math.round(b.level), cap: b.cap });
    }
    if (url.pathname === '/budget/limited') {
      const { retryAfterMs } = await request.json() as { retryAfterMs: number };
      limited(b, now, kind, Math.max(0, retryAfterMs || 0));
      return Response.json({ ok: true, level: Math.round(b.level), cap: b.cap });
    }
    if (url.pathname === '/budget/state') return Response.json({ ...b, level: Math.round(b.level) });
    return new Response('Not found', { status: 404 });
  }

  private async models(request: Request, url: URL): Promise<Response> {
    const now = Date.now();
    for (const [id, v] of this.blocked) if (v.until <= now) this.blocked.delete(id);
    if (url.pathname === '/models/block') {
      const { id, reason, ttlMs } = await request.json() as { id: string; reason?: string; ttlMs?: number };
      if (id) this.blocked.set(id, { until: now + Math.max(60_000, ttlMs ?? 6 * 3600_000), reason: reason ?? '' });
    } else if (url.pathname === '/models/clear') {
      const { id } = await request.json() as { id: string };
      this.blocked.delete(id);
    } else if (url.pathname !== '/models/state') {
      return new Response('Not found', { status: 404 });
    }
    return Response.json({ blocked: [...this.blocked].map(([id, v]) => ({ id, reason: v.reason, until: new Date(v.until).toISOString() })) });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/budget/')) return this.budget(request, url);
    if (url.pathname.startsWith('/models/')) return this.models(request, url);
    if (url.pathname !== '/hit') return new Response('Not found', { status: 404 });

    const limit         = Math.max(1, parseInt(url.searchParams.get('limit')  ?? '', 10) || 1);
    const windowSeconds = Math.max(1, parseInt(url.searchParams.get('window') ?? '', 10) || 60);

    const nowSec = Math.floor(Date.now() / 1000);
    const win    = Math.floor(nowSec / windowSeconds);

    let st = (await this.state.storage.get('s')) as WindowState | undefined;
    if (!st || st.win !== win) st = { win, count: 0 };

    const retryAfter = Math.max(1, (win + 1) * windowSeconds - nowSec);

    if (st.count >= limit) {
      return Response.json({ allowed: false, count: st.count, limit, retryAfter });
    }

    st.count += 1;
    await this.state.storage.put('s', st);
    // Auto-pulizia: a fine finestra + 1 finestra di margine lo storage viene cancellato.
    await this.state.storage.setAlarm(Date.now() + windowSeconds * 2000);

    return Response.json({ allowed: true, count: st.count, limit, retryAfter });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

// Entry point richiesto dal runtime Workers. Il Worker non espone nulla in pubblico:
// l'unico accesso è via binding Durable Object dalle Pages Functions.
export default {
  async fetch(): Promise<Response> {
    return new Response('rate-limiter: no public routes', { status: 404 });
  },
};
