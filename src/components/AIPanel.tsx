import { useState, useRef, useEffect, useMemo } from 'react';
import { type HistoricalEvent, type Locale, CATEGORY_COLORS, CATEGORY_LABELS } from '../types';
import { supabase } from '../lib/supabase';
import './AIPanel.css';

class RateLimitError extends Error {
  retryAfter: number;
  busy: boolean;   // true = servizio AI saturo (non è colpa dell'utente)
  constructor(retryAfter: number, busy = false) { super('rate_limit'); this.retryAfter = retryAfter; this.busy = busy; }
}

interface Usage { used: number; limit: number }

/** Quota mensile di chat esaurita (C6): non e' un'attesa breve, quindi niente conto alla rovescia. */
class QuotaError extends Error {
  used: number; limit: number; resetAt: string;
  constructor(used: number, limit: number, resetAt: string) { super('quota_exceeded'); this.used = used; this.limit = limit; this.resetAt = resetAt; }
}

function quotaText(err: QuotaError, locale: string): string {
  const d = new Date(err.resetAt);
  const when = Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(locale === 'it' ? 'it-IT' : 'en-GB', { day: 'numeric', month: 'long' });
  return locale === 'it'
    ? `🔒 Hai raggiunto il limite mensile di ${err.limit} chat.${when ? ` Si rinnova il ${when}.` : ''}`
    : `🔒 You have reached the monthly limit of ${err.limit} chats.${when ? ` It renews on ${when}.` : ''}`;
}

function rateLimitText(err: RateLimitError, locale: string): string {
  if (err.busy) return locale === 'it'
    ? `⏱ L'assistente è molto richiesto in questo momento. Riprova tra ${err.retryAfter} secondi.`
    : `⏱ The assistant is very busy right now. Try again in ${err.retryAfter} seconds.`;
  return locale === 'it'
    ? `⏱ Troppe richieste. Riprova tra ${err.retryAfter} secondi.`
    : `⏱ Too many requests. Try again in ${err.retryAfter} seconds.`;
}

interface Props {
  event:          HistoricalEvent | null;
  locale:         Locale;
  onClose:        () => void;
  events?:        HistoricalEvent[];
  onSelectEvent?: (ev: HistoricalEvent) => void;
  fullscreen?:    boolean;
}

function findCorrelations(ev: HistoricalEvent, all: HistoricalEvent[]): HistoricalEvent[] {
  return all
    .filter(e => e.id !== ev.id && !e.isCosmic)
    .map(e => {
      const yearDiff = Math.abs(e.year - ev.year);
      let score = 1 / (1 + yearDiff / 500);
      if (ev.lat != null && ev.lng != null && e.lat != null && e.lng != null) {
        const d = Math.hypot(e.lat - ev.lat, e.lng - ev.lng);
        score += 0.5 / (1 + d / 20);
      }
      // Bonus per categoria diversa (relazioni interdisciplinari)
      if (e.category !== ev.category) score += 0.3;
      return { e, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(x => x.e);
}

interface Msg { role: 'user' | 'ai'; text: string }

async function askEntity(
  event: HistoricalEvent,
  question: string,
  history: Msg[],
  locale: Locale,
): Promise<{ answer: string; usage?: Usage }> {
  // C6: identita' dell'utente per il metering. Header dedicato (NON Authorization: su staging
  // un Bearer sostituirebbe le credenziali Basic del browser e il middleware risponderebbe 401).
  const { data: { session } } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (session?.access_token) headers['X-Supabase-Token'] = session.access_token;
  const res = await fetch('/api/entity-chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      entity: { title: event.title, description: event.description, year: event.year, category: event.category },
      question,
      history: history.map(m => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.text })),
      locale,
    }),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({})) as Record<string, unknown>;
    console.error('[entity-chat] API error', res.status, errBody);
    if (res.status === 429 && errBody.error === 'quota_exceeded') {
      throw new QuotaError(Number(errBody.used ?? 0), Number(errBody.limit ?? 0), String(errBody.resetAt ?? ''));
    }
    if (res.status === 429) throw new RateLimitError(Number(errBody.retryAfter ?? 60), errBody.error === 'ai_busy');
    throw new Error(`HTTP ${res.status}: ${errBody.error ?? 'unknown'}`);
  }
  const json = await res.json() as { ok: boolean; data: { answer: string }; usage?: Usage };
  return { answer: json.data.answer, usage: json.usage };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function formatYear(year: number, locale: Locale): string {
  if (year > 0) return locale === 'it' ? `${year} d.C.` : `${year} AD`;
  return locale === 'it' ? `${Math.abs(year)} a.C.` : `${Math.abs(year)} BC`;
}

type ResizeDir = 'se' | 'sw' | 'ne' | 'nw' | 'n' | 's' | 'e' | 'w';

const DEFAULT_W = 340;
const DEFAULT_H = 480;
const MIN_W = 260;
const MIN_H = 300;

export function AIPanel({ event, locale, onClose, events = [], onSelectEvent, fullscreen = false }: Props) {
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [rateLimitSecs, setRateLimitSecs] = useState(0);
  const [usage, setUsage] = useState<Usage | null>(null);   // solo se esiste una quota mensile (limit > 0)
  const quotaReached = !!usage && usage.limit > 0 && usage.used >= usage.limit;
  const rateLimitUntilRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState({ w: DEFAULT_W, h: DEFAULT_H });

  const dragging = useRef(false);
  const resizing = useRef(false);
  const startX = useRef(0);
  const startY = useRef(0);
  const startPos = useRef({ x: 0, y: 0 });
  const startSize = useRef({ w: DEFAULT_W, h: DEFAULT_H });

  const correlations = useMemo(
    () => (event && events.length > 0 ? findCorrelations(event, events) : []),
    [event?.id, events], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Scroll verso il basso solo quando l'utente ha inviato un messaggio, mai per l'analisi automatica
  const userSentRef = useRef(false);

  useEffect(() => {
    // Scroll in cima al mount (pannello appena aperto)
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Scroll in cima al cambio entità
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    userSentRef.current = false;
  }, [event?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!bodyRef.current || !userSentRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    userSentRef.current = false;
  }, [messages]);

  useEffect(() => {
    const id = setInterval(() => {
      if (!rateLimitUntilRef.current) return;
      const secs = Math.max(0, Math.ceil((rateLimitUntilRef.current - Date.now()) / 1000));
      setRateLimitSecs(secs);
      if (secs === 0) rateLimitUntilRef.current = null;
    }, 500);
    return () => clearInterval(id);
  }, []);

  // Auto-analysis when entity changes
  useEffect(() => {
    if (!event) { setMessages([]); setBusy(false); return; }

    const correlated = events.length > 0 ? findCorrelations(event, events) : [];
    const yr = formatYear(event.year, locale);

    const correlatedHint = correlated.map(e => e.title).join(', ');
    const prompt = locale === 'it'
      ? `ANALISI — entità correlate già trovate sulla mappa: ${correlatedHint || 'nessuna ancora, suggerisci tu'}.`
      : `ANALYSIS — correlated entities already found on the map: ${correlatedHint || 'none yet, suggest your own'}.`;

    setMessages([{ role: 'ai', text: locale === 'it' ? '⬡ Analisi in corso…' : '⬡ Analyzing…' }]);
    setBusy(true);

    askEntity(event, prompt, [], locale)
      .then(({ answer, usage: u }) => {
        if (u && u.limit > 0) setUsage(u);
        setMessages([{ role: 'ai', text: answer }]);
      })
      .catch((err) => {
        if (err instanceof RateLimitError) {
          rateLimitUntilRef.current = Date.now() + err.retryAfter * 1000;
          setRateLimitSecs(err.retryAfter);
          setMessages([{ role: 'ai', text: rateLimitText(err, locale) }]);
          return;
        }
        const cleanDesc = decodeHtmlEntities(event.description);
        const isDisambig = /^Disambiguazione|^Disambiguation/i.test(cleanDesc.trim());
        const descLine = isDisambig ? '' : `\n${cleanDesc}`;
        const intro = locale === 'it'
          ? `✦ ${event.title} (${yr})${descLine}\n\n🔭 Entità correlate da esplorare sulla mappa:`
          : `✦ ${event.title} (${yr})${descLine}\n\n🔭 Related entities to explore on the map:`;
        const list = correlated.map(e => {
          const catLabel = CATEGORY_LABELS[e.category] ?? e.category;
          const raw = decodeHtmlEntities(e.description);
          const clean = /^Disambiguazione|^Disambiguation/i.test(raw.trim()) ? '' : raw;
          const desc = clean.length > 120 ? clean.slice(0, 120) + '…' : clean;
          return locale === 'it'
            ? `• ${e.title} (${formatYear(e.year, 'it')}) [${catLabel}]${desc ? `\n  ${desc}` : ''}`
            : `• ${e.title} (${formatYear(e.year, 'en')}) [${catLabel}]${desc ? `\n  ${desc}` : ''}`;
        }).join('\n\n');
        const outro = locale === 'it'
          ? '\n\nClicca su un\'entità sopra per esplorarla, o scrivimi una domanda.'
          : '\n\nClick an entity above to explore it, or ask me a question.';
        setMessages([{ role: 'ai', text: `${intro}\n\n${list}${outro}` }]);
      })
      .finally(() => setBusy(false));

  }, [event?.id, locale]); // eslint-disable-line react-hooks/exhaustive-deps

  function defaultPos() {
    const consoleH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--console-h')) || 0;
    return {
      x: Math.max(0, window.innerWidth - size.w - 14),
      y: Math.max(0, window.innerHeight - consoleH - size.h - 8),
    };
  }

  function onHeaderMouseDown(e: React.MouseEvent) {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const current = pos ?? defaultPos();
    dragging.current = true;
    startX.current = e.clientX;
    startY.current = e.clientY;
    startPos.current = current;
    document.body.style.cursor = 'move';
    document.body.style.userSelect = 'none';

    function onMove(ev: MouseEvent) {
      if (!dragging.current) return;
      setPos({
        x: Math.max(0, Math.min(window.innerWidth - 80, startPos.current.x + ev.clientX - startX.current)),
        y: Math.max(0, Math.min(window.innerHeight - 40, startPos.current.y + ev.clientY - startY.current)),
      });
    }
    function onUp() {
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function onResizeMouseDown(e: React.MouseEvent, dir: ResizeDir) {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    startX.current = e.clientX;
    startY.current = e.clientY;
    startSize.current = { w: size.w, h: size.h };
    const current = pos ?? defaultPos();
    startPos.current = current;
    const cursors: Record<ResizeDir, string> = {
      se: 'se-resize', sw: 'sw-resize', ne: 'ne-resize', nw: 'nw-resize',
      n: 'n-resize', s: 's-resize', e: 'e-resize', w: 'w-resize',
    };
    document.body.style.cursor = cursors[dir];
    document.body.style.userSelect = 'none';

    function onMove(ev: MouseEvent) {
      if (!resizing.current) return;
      const dx = ev.clientX - startX.current;
      const dy = ev.clientY - startY.current;
      let { x, y } = startPos.current;
      let { w, h } = startSize.current;
      if (dir.includes('e')) w = Math.max(MIN_W, w + dx);
      if (dir.includes('s')) h = Math.max(MIN_H, h + dy);
      if (dir.includes('w')) { const nw = Math.max(MIN_W, w - dx); x = startPos.current.x + (w - nw); w = nw; }
      if (dir.includes('n')) { const nh = Math.max(MIN_H, h - dy); y = startPos.current.y + (h - nh); h = nh; }
      setSize({ w, h });
      if (dir !== 'e' && dir !== 's' && dir !== 'se') setPos({ x, y });
    }
    function onUp() {
      resizing.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  async function send() {
    if (!input.trim() || busy) return;
    const question = input.trim();
    setInput('');
    const next: Msg[] = [...messages, { role: 'user', text: question }];
    userSentRef.current = true;
    setMessages(next);
    setBusy(true);
    try {
      let reply: string;
      if (event) {
        const r = await askEntity(event, question, next, locale);
        if (r.usage && r.usage.limit > 0) setUsage(r.usage);
        reply = r.answer;
      } else {
        reply = locale === 'it' ? 'Seleziona prima un\'entità sulla mappa.' : 'Please select an entity on the map first.';
      }
      userSentRef.current = true;
      setMessages(prev => [...prev, { role: 'ai', text: reply }]);
    } catch (err) {
      userSentRef.current = true;
      if (err instanceof RateLimitError) {
        rateLimitUntilRef.current = Date.now() + err.retryAfter * 1000;
        setRateLimitSecs(err.retryAfter);
        setMessages(prev => [...prev, { role: 'ai', text: rateLimitText(err, locale) }]);
      } else if (err instanceof QuotaError) {
        setUsage({ used: err.used, limit: err.limit });
        setMessages(prev => [...prev, { role: 'ai', text: quotaText(err, locale) }]);
      } else {
        setMessages(prev => [...prev, {
          role: 'ai',
          text: locale === 'it'
            ? 'Servizio AI momentaneamente non disponibile.'
            : 'AI service temporarily unavailable.',
        }]);
      }
    } finally {
      setBusy(false);
    }
  }

  const resolvedPos = pos ?? defaultPos();

  return (
    <div
      ref={panelRef}
      className="aip"
      style={fullscreen
        ? { top: 0, left: 0, width: '100%', height: '100%', borderRadius: 0 }
        : { left: resolvedPos.x, top: resolvedPos.y, width: size.w, height: size.h }
      }
    >
      {/* Resize handles */}
      <div className="aip__resize aip__resize--n"  onMouseDown={e => onResizeMouseDown(e, 'n')} />
      <div className="aip__resize aip__resize--s"  onMouseDown={e => onResizeMouseDown(e, 's')} />
      <div className="aip__resize aip__resize--e"  onMouseDown={e => onResizeMouseDown(e, 'e')} />
      <div className="aip__resize aip__resize--w"  onMouseDown={e => onResizeMouseDown(e, 'w')} />
      <div className="aip__resize aip__resize--nw" onMouseDown={e => onResizeMouseDown(e, 'nw')} />
      <div className="aip__resize aip__resize--ne" onMouseDown={e => onResizeMouseDown(e, 'ne')} />
      <div className="aip__resize aip__resize--sw" onMouseDown={e => onResizeMouseDown(e, 'sw')} />
      <div className="aip__resize aip__resize--se" onMouseDown={e => onResizeMouseDown(e, 'se')} />

      <div className="aip__hd" onMouseDown={onHeaderMouseDown} style={{ cursor: 'move' }}>
        <span className="aip__hd-ic">⬡</span>
        <span className="aip__hd-title">ASSISTENTE VIAGGIO AI</span>
        <button className="aip__close" onClick={onClose} aria-label="Chiudi">✕</button>
      </div>

      <div className="aip__ai-disclaimer">
        ⚠ {locale === 'it'
          ? 'Contenuti generati da IA · Potrebbero contenere inesattezze'
          : 'AI-generated content · May contain inaccuracies'}
      </div>

      <div className="aip__body" ref={bodyRef}>
        {!event && messages.length === 0 && (
          <p className="aip__hint">
            {locale === 'it'
              ? 'Seleziona un\'entità sulla mappa per analisi e correlazioni automatiche.'
              : 'Select an entity on the map for automatic analysis and correlations.'}
          </p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`aip__msg aip__msg--${m.role}`}>
            {m.role === 'ai' && <span className="aip__msg-ic">⬡</span>}
            <span className="aip__msg-txt" style={{ whiteSpace: 'pre-wrap' }}>{m.text}</span>
          </div>
        ))}
        {busy && (
          <div className="aip__msg aip__msg--ai">
            <span className="aip__msg-ic">⬡</span>
            <span className="aip__msg-txt aip__msg--thinking">◈ ◈ ◈</span>
          </div>
        )}
      </div>

      {correlations.length > 0 && (
        <div className="aip__tags">
          <span className="aip__tags-lbl">
            {locale === 'it' ? 'Esplora:' : 'Explore:'}
          </span>
          {correlations.map(e => (
            <button
              key={e.id}
              className="aip__tag"
              style={{ '--tag-clr': CATEGORY_COLORS[e.category] } as React.CSSProperties}
              onClick={() => onSelectEvent?.(e)}
              title={e.description}
            >
              {e.title}
            </button>
          ))}
        </div>
      )}

      {rateLimitSecs > 0 && (
        <div className="aip__rate-limit">
          {locale === 'it' ? `⏱ Riprova tra ${rateLimitSecs}s` : `⏱ Retry in ${rateLimitSecs}s`}
        </div>
      )}
      {usage && usage.limit > 0 && (
        <div className={`aip__usage${quotaReached ? ' aip__usage--full' : ''}`}>
          {locale === 'it'
            ? `📊 ${Math.min(usage.used, usage.limit)}/${usage.limit} chat usate questo mese`
            : `📊 ${Math.min(usage.used, usage.limit)}/${usage.limit} chats used this month`}
        </div>
      )}
      <div className="aip__inp-row">
        <div className="aip__inp-wrap">
          <input
            className="aip__inp"
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && send()}
            placeholder={locale === 'it' ? 'Chiedimi qualcosa…' : 'Ask me something…'}
            autoComplete="off"
            spellCheck={false}
            disabled={busy || rateLimitSecs > 0 || quotaReached}
          />
        </div>
        <button
          className="aip__send"
          onClick={send}
          disabled={busy || !input.trim() || rateLimitSecs > 0 || quotaReached}
          aria-label="Invia"
        >▷</button>
      </div>
    </div>
  );
}
