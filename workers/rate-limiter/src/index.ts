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
// Pulizia: ogni istanza programma un alarm a fine finestra + margine e poi
// cancella il proprio storage, così gli IP inattivi non occupano spazio.
/* eslint-disable @typescript-eslint/no-explicit-any */

interface WindowState {
  win:   number;   // indice della finestra corrente
  count: number;   // richieste già contate nella finestra
}

export class RateLimiter {
  private state: any;   // DurableObjectState

  constructor(state: any, _env: unknown) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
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
