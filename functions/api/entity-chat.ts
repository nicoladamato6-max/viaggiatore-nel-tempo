// POST /api/entity-chat — conversational AI about a selected historical entity
// Follows the same AI-backend pattern as /api/summarize
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  checkRateLimit, meterAiUsage, nextQuotaReset, type AiUsage,
  groqBudgetAcquire, groqBudgetSettle, groqBudgetLimited, type GroqBudgetEnv,
} from './_shared';

interface ChatEnv extends GroqBudgetEnv {
  ENVIRONMENT?: string;
  AI?: { run: (model: string, opts: object) => Promise<any> };
  AI_FALLBACK_MODEL?: string;   // Modello Workers AI preferito per il fallback (default: vedi CF_FALLBACK_MODELS)
  ANTHROPIC_API_KEY?: string;
  GROQ_API_KEY?: string;
  AI_MODEL?: string;
  VIAGGIATORE_KV?: any;
  RL_ENTITY_CHAT?: string;  // Rate limit soglia (default: 20 req/min)
  AI_CHAT_MONTHLY_LIMIT?: string;  // Quota mensile di chat per utente (default 0 = nessun limite, solo misurazione)
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
}

interface EntityContext {
  title:       string;
  description: string;
  year:        number;
  category:    string;
}

interface ChatMessage {
  role:    'user' | 'assistant';
  content: string;
}

interface RequestBody {
  entity:   EntityContext;
  question: string;
  history:  ChatMessage[];
  locale:   'it' | 'en';
}

interface ChatResponse {
  answer:      string;
  suggestions: string[];
}

function cors(status = 200) {
  return new Response(null, {
    status,
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Supabase-Token' },
  });
}
function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

function fmtYear(year: number, it: boolean): string {
  const abs = Math.abs(year);
  if (abs >= 1e9) return `${(abs / 1e9).toFixed(1)} ${it ? 'miliardi di anni fa' : 'billion years ago'}`;
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(0)} ${it ? 'milioni di anni fa' : 'million years ago'}`;
  return `${abs.toLocaleString('it')} ${year < 0 ? (it ? 'a.C.' : 'BC') : (it ? 'd.C.' : 'AD')}`;
}

function decodeHtml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function cleanDescription(desc: string): string {
  const d = decodeHtml(desc).trim();
  if (/^Disambiguazione|^Disambiguation/i.test(d)) return '';
  return d;
}

/** System prompt for the INITIAL analysis — plain text, no JSON required */
function buildAnalysisPrompt(entity: EntityContext, locale: string): string {
  const it   = locale === 'it';
  const year = fmtYear(entity.year, it);
  const desc = cleanDescription(entity.description);

  if (it) return `Sei una guida storica appassionata che svela connessioni tra epoche, discipline e culture.
Entità: "${entity.title}" (${year}, ${entity.category}).${desc ? `\nContesto: ${desc}` : ''}

Scrivi un'analisi narrativa in prosa libera (niente elenchi puntati, niente JSON, niente frecce). Struttura:
1. Apertura (2 frasi): un dettaglio sorprendente su "${entity.title}" che cattura l'attenzione.
2. Per ognuna delle 5 entità correlate scrivi un paragrafo così:
   — Prima: spiega CONCRETAMENTE il nesso con "${entity.title}". Non basta dire che entrambe appartengono allo stesso periodo. Vuoi rispondere a: cosa c'entra quell'entità con "${entity.title}"? C'è stata una commissione, un incontro, un'influenza diretta, un contrasto illuminante? Scrivi: "[entità] e ${entity.title} si incrociarono quando..." oppure "${entity.title} rese possibile [entità] perché..." oppure "Mentre ${entity.title} faceva X, [entità] stava..."
   — Poi: presenta l'entità con un dettaglio affascinante e non ovvio.
   — Infine: una frase suggestiva che invita a esplorarla sulla mappa.
Tono: narratore storico appassionato. Solo testo piano, niente link Markdown né URL.`;

  return `You are a passionate historical guide who unveils connections across eras, disciplines and cultures.
Entity: "${entity.title}" (${year}, ${entity.category}).${desc ? `\nContext: ${desc}` : ''}

Write a narrative analysis in free prose (no bullet lists, no JSON, no arrows). Structure:
1. Opening (2 sentences): a surprising detail about "${entity.title}" that grabs attention.
2. For each of the 5 correlated entities write a paragraph:
   — First: explain CONCRETELY how that entity connects to "${entity.title}". It is not enough to say both belong to the same period. Answer: what does that entity have to do with "${entity.title}"? Was there a commission, an encounter, a direct influence, an illuminating contrast? Write: "[entity] and ${entity.title} crossed paths when..." or "${entity.title} made [entity] possible because..." or "While ${entity.title} was doing X, [entity] was..."
   — Then: introduce the entity with a fascinating, non-obvious detail.
   — Finally: a suggestive sentence inviting the user to explore it on the map.
Tone: passionate historical narrator. Plain text only, no Markdown links or URLs.`;
}

/** System prompt for FOLLOW-UP questions — JSON output */
function buildSystemPrompt(entity: EntityContext, locale: string): string {
  const it   = locale === 'it';
  const year = fmtYear(entity.year, it);
  const desc = cleanDescription(entity.description);

  if (it) return `Sei una guida storica appassionata. Entità selezionata: "${entity.title}" (${year}).${desc ? `\nContesto: ${desc}` : ''}
Rispondi in italiano in modo evocativo e coinvolgente. Aggiungi dettagli storici precisi e non ovvi.
Proponi 3-5 entità storiche navigabili già citate nel testo come suggerimenti.
Non usare link Markdown né URL. Rispondi SOLO con JSON valido: {"answer":"...","suggestions":["Nome1","Nome2"]}`;

  return `You are a passionate historical guide. Selected entity: "${entity.title}" (${year}).${desc ? `\nContext: ${desc}` : ''}
Reply in English evocatively and engagingly. Add precise, non-obvious historical details.
Propose 3-5 navigable historical entities already cited in the text as suggestions.
No Markdown links or URLs. Reply ONLY with valid JSON: {"answer":"...","suggestions":["Name1","Name2"]}`;
}

function extractChatJSON(raw: string): ChatResponse {
  const stripped = raw.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();

  // Try full JSON parse first
  const match = stripped.match(/\{[\s\S]*\}/);
  if (match) {
    for (const candidate of [match[0], match[0].replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown>;
        return {
          answer:      String(parsed.answer ?? ''),
          suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.map(String) : [],
        };
      } catch { /* try next */ }
    }
  }

  // Fallback: extract "answer" value via regex even if JSON is truncated
  const answerMatch = stripped.match(/"answer"\s*:\s*"([\s\S]*)/);
  if (answerMatch) {
    // The answer value may be unterminated — take everything up to the last complete sentence
    let text = answerMatch[1];
    // Remove trailing partial content after last sentence-ending punctuation
    const lastPunct = Math.max(text.lastIndexOf('.'), text.lastIndexOf('!'), text.lastIndexOf('?'));
    if (lastPunct > 50) text = text.slice(0, lastPunct + 1);
    // Extract suggestions if present
    const sugMatch = stripped.match(/"suggestions"\s*:\s*\[([\s\S]*?)\]/);
    const suggestions: string[] = [];
    if (sugMatch) {
      const names = sugMatch[1].match(/"([^"]+)"/g);
      if (names) suggestions.push(...names.map(n => n.replace(/"/g, '')));
    }
    return { answer: text.trim(), suggestions };
  }

  throw new Error('No JSON or answer field found');
}

// Modelli Workers AI per il fallback, in ordine di preferenza. Verificati su staging il 25/12/2026 nel piano Free
// (il vecchio deepseek-v4.1-flash-1017 NON e' disponibile nel piano Free; molti altri sono stati ritirati: 5028).
// Se uno viene ritirato si passa automaticamente al successivo. AI_FALLBACK_MODEL ha la precedenza.
const CF_FALLBACK_MODELS = [
  '@cf/openai/gpt-oss-120b',                     // stesso modello di Groq: stesso comportamento sui prompt
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
];

/** I modelli Workers AI rispondono in formati diversi: { response } oppure stile OpenAI { choices[0].message.content }. */
function cfText(r: any): string {
  if (typeof r?.response === 'string') return r.response;
  if (typeof r?.generated_text === 'string') return r.generated_text;
  const c = r?.choices?.[0]?.message?.content;
  return typeof c === 'string' ? c : '';
}

async function callCloudflareAI(
  env: ChatEnv, systemPrompt: string, messages: ChatMessage[], question: string,
  onModel?: (m: string) => void,
): Promise<string> {
  if (!env.AI) throw new Error('AI binding not configured');
  const cfMessages = [
    { role: 'system', content: systemPrompt },
    // Last 6 messages of history (3 turns) to stay within context
    ...messages.slice(-6).map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];
  const models = [...new Set([env.AI_FALLBACK_MODEL?.trim(), ...CF_FALLBACK_MODELS].filter((m): m is string => !!m))];
  let lastErr: unknown = new Error('nessun modello Workers AI configurato');
  for (const m of models) {
    try {
      const result = await env.AI.run(m, { messages: cfMessages, max_tokens: 1500 });
      const text = cfText(result).trim();
      if (!text) throw new Error('risposta vuota');
      onModel?.(m);
      return text;
    } catch (e) {
      lastErr = e;
      console.warn(`[entity-chat] Workers AI ${m} non utilizzabile: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
    }
  }
  throw lastErr;
}

// Groq — OpenAI-compatible, free tier, molto affidabile
/** Dati utili al budget globale, letti dalla risposta di Groq (token usati e header x-ratelimit-*). */
interface GroqMeta { totalTokens?: number; limitTokens?: number; remainingTokens?: number }

/** Groq ha rifiutato per limite di token/richieste (429): porta con sé i secondi di attesa suggeriti. */
class GroqBusyError extends Error {
  retryAfter: number;
  constructor(retryAfter: number, detail: string) { super(`Groq 429: ${detail}`); this.retryAfter = retryAfter; }
}

/** Secondi di attesa dal 429 di Groq: header Retry-After, altrimenti dal testo "try again in 6.495s / 850ms / 1m2.5s". */
function groqRetrySeconds(header: string | null, body: string): number {
  let secs = Number(header);
  if (!Number.isFinite(secs) || secs <= 0) {
    const m = body.match(/try again in\s+(?:(\d+)m)?\s*([\d.]+)(ms|s)\b/i);
    secs = m ? Number(m[1] ?? 0) * 60 + (m[3].toLowerCase() === 'ms' ? Number(m[2]) / 1000 : Number(m[2])) : 10;
  }
  return Math.min(120, Math.max(1, Math.ceil(secs)));   // tetto 120s: il pannello disattiva l'input per questo tempo
}

async function callGroq(
  env: ChatEnv, systemPrompt: string, messages: ChatMessage[], question: string,
  jsonMode = false,
  onMeta?: (m: GroqMeta) => void,
): Promise<string> {
  if (!env.GROQ_API_KEY) throw new Error('GROQ_API_KEY not set');
  const apiKey = env.GROQ_API_KEY.trim(); // rimuove eventuali \n dalla UI Cloudflare
  const groqMessages = [
    { role: 'system', content: systemPrompt },
    ...messages.slice(-6).map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];
  const send = (withJsonMode: boolean) => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model:      'openai/gpt-oss-120b',
      max_tokens: 2000,
      messages:   groqMessages,
      // JSON mode: riduce i casi in cui il modello risponde in prosa invece che in JSON (F1).
      // Il prompt di follow-up contiene già la parola JSON, requisito di Groq per questa modalità.
      ...(withJsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
  });

  let res = await send(jsonMode);
  if (!res.ok && jsonMode && res.status === 400) {
    // F1b: in JSON mode Groq risponde 400 (es. json_validate_failed) quando il JSON generato non è
    // valido. Ritentiamo senza JSON mode: il testo ottenuto passa da extractChatJSON / fallback in prosa.
    console.warn(`[entity-chat] Groq 400 in JSON mode — retry senza JSON mode: ${(await res.text()).slice(0, 300)}`);
    res = await send(false);
  }
  if (!res.ok) {
    const detail = await res.text();
    if (res.status === 429) throw new GroqBusyError(groqRetrySeconds(res.headers.get('retry-after'), detail), detail.slice(0, 300));
    throw new Error(`Groq ${res.status}: ${detail}`);
  }
  const data = await res.json() as { choices: Array<{ message: { content: string } }>; usage?: { total_tokens?: number } };
  const num = (h: string) => { const v = parseInt(res.headers.get(h) ?? '', 10); return Number.isFinite(v) ? v : undefined; };
  onMeta?.({ totalTokens: data.usage?.total_tokens, limitTokens: num('x-ratelimit-limit-tokens'), remainingTokens: num('x-ratelimit-remaining-tokens') });
  return data.choices[0].message.content;
}

async function callClaudeHaiku(
  env: ChatEnv, systemPrompt: string, messages: ChatMessage[], question: string
): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');
  const cfMessages = [
    ...messages.slice(-6).map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model:      'claude-haiku-5-5',
      max_tokens: 600,
      system:     systemPrompt,
      messages:   cfMessages,
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const data = await res.json() as { content: Array<{ text: string }> };
  return data.content[0].text;
}

export const onRequestOptions = async (): Promise<Response> => cors();

export const onRequestPost = async (context: { request: Request; env: ChatEnv; waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> => {
  // PROBE-TEMPORANEO (da rimuovere): solo staging, elenca quali modelli Workers AI sono usabili nel piano Free.
  const probe = context.request.headers.get('X-Probe-Models');
  if (probe && context.env.ENVIRONMENT === 'staging' && context.env.AI) {
    const out: Record<string, unknown> = {};
    for (const m of probe.split(',').map(x => x.trim()).filter(Boolean)) {
      const t = Date.now();
      try {
        const real = context.request.headers.get('X-Probe-Real');
        const ent: EntityContext = { title: 'Fondazione di Siracusa', description: 'colonia corinzia', year: -733, category: 'storia' };
        const msgs = real
          ? [{ role: 'system', content: buildAnalysisPrompt(ent, 'it') }, { role: 'user', content: 'ANALISI — entità correlate sulla mappa: Periandro, Olimpia, Archimede, Dionisio I.' }]
          : [{ role: 'user', content: 'Rispondi in italiano con una frase breve: qual e la capitale della Francia?' }];
        const r = await context.env.AI.run(m, { messages: msgs, max_tokens: real ? 1500 : 40 }) as any;
        out[m] = { ok: true, ms: Date.now() - t, chars: cfText(r).length, sample: cfText(r).slice(0, 110) };
      } catch (e) { out[m] = { ok: false, ms: Date.now() - t, err: (e instanceof Error ? e.message : String(e)).slice(0, 160) }; }
    }
    return jsonRes({ probe: out });
  }
  const rl = await checkRateLimit(context.request, 'entity-chat', context.env, parseInt(context.env.RL_ENTITY_CHAT ?? '20'), 60);
  if (rl) return rl;

  let body: RequestBody;
  try {
    body = await context.request.json() as RequestBody;
  } catch {
    return jsonRes({ error: 'Invalid JSON body' }, 400);
  }

  const { entity, question, history = [], locale = 'it' } = body;
  if (!entity?.title || !question?.trim()) {
    return jsonRes({ error: 'entity and question are required' }, 400);
  }

  // Initial auto-analysis uses plain-text prompt (no JSON required → no parse failures)
  const isAnalysis = /^ANALISI\b|^ANALYSIS\b/i.test(question.trim());
  const systemPrompt = isAnalysis ? buildAnalysisPrompt(entity, locale) : buildSystemPrompt(entity, locale);
  const model = context.env.AI_MODEL ?? 'groq';

  // C6: misura il consumo dell'utente (e applica la quota mensile se AI_CHAT_MONTHLY_LIMIT > 0).
  // L'analisi automatica e' solo misurata; le domande scritte dall'utente sono soggette a quota.
  const chatLimit = Math.max(0, parseInt(context.env.AI_CHAT_MONTHLY_LIMIT ?? '0', 10) || 0);
  const meter = await meterAiUsage(context.request, context.env, isAnalysis ? 'analysis' : 'chat', chatLimit);
  if (meter.kind === 'auth_required') {
    return jsonRes({ error: 'auth_required', message: 'Accedi per usare l\'assistente AI.' }, 401);
  }
  if (meter.kind === 'exceeded') {
    return jsonRes({
      error: 'quota_exceeded',
      message: 'Hai raggiunto il limite mensile di chat.',
      used: meter.usage.used, limit: meter.usage.limit, resetAt: nextQuotaReset(),
    }, 429);
  }
  const usage: AiUsage | undefined = meter.usage;

  let raw: string;
  let usedModel = model;
  const dbg: Record<string, unknown> = {};   // solo staging: diagnostica del budget Groq nella risposta
  const isStaging = context.env.ENVIRONMENT === 'staging';
  try {
    if (model === 'claude-haiku') {
      raw = await callClaudeHaiku(context.env, systemPrompt, history, question);
    } else if (model === 'cloudflare-ai') {
      raw = await callCloudflareAI(context.env, systemPrompt, history, question);
    } else {
      const bkind = isAnalysis ? 'analysis' : 'chat';
      const ticket = await groqBudgetAcquire(context.env, bkind);   // G1: null = budget non disponibile, si procede
      dbg.budget = ticket ? { ok: ticket.ok, delayMs: ticket.ok ? ticket.delayMs : undefined, retryAfterMs: ticket.ok ? undefined : ticket.retryAfterMs, level: ticket.level, cap: ticket.cap } : null;
      const later = (p: Promise<unknown>) => (context.waitUntil ? context.waitUntil(p) : void p.catch(() => {}));
      try {
        if (isStaging && context.request.headers.get('X-Force-Fallback')) {
          throw new GroqBusyError(5, 'fallback forzato (solo staging, per test)');
        }
        if (ticket && !ticket.ok) {
          // Previsione: Groq non avra' token a sufficienza entro l'attesa massima. Niente chiamata destinata a fallire:
          // si passa al fallback (se c'e') oppure si risponde 429 con l'attesa esatta.
          throw new GroqBusyError(Math.max(1, Math.ceil(ticket.retryAfterMs / 1000)), 'budget Groq esaurito (previsione)');
        }
        if (ticket && ticket.delayMs > 0) await new Promise(r => setTimeout(r, ticket.delayMs));
        let meta: GroqMeta = {};
        raw = await callGroq(context.env, systemPrompt, history, question, !isAnalysis, m => { meta = m; });
        dbg.groq = meta;
        if (ticket?.ok) later(groqBudgetSettle(context.env, { kind: bkind, reserved: ticket.reserved, actual: meta.totalTokens ?? ticket.reserved, limit: meta.limitTokens, remaining: meta.remainingTokens }));
      } catch (groqErr) {
        if (ticket?.ok) {
          // La prenotazione va sempre chiusa: rimborso, e se Groq ha detto 429 si allinea il contatore alla sua attesa.
          later(groqBudgetSettle(context.env, { kind: bkind, reserved: ticket.reserved }));
          if (groqErr instanceof GroqBusyError) later(groqBudgetLimited(context.env, bkind, groqErr.retryAfter * 1000));
        }
        if (!context.env.AI) throw groqErr;
        try {
          raw = await callCloudflareAI(context.env, systemPrompt, history, question, m => { dbg.fallbackModel = m; });
          usedModel = 'cloudflare-ai';
        } catch (cfErr) {
          // P14: il fallback Workers AI non e' mai stato verificato in produzione. Il motivo va nei log (e, solo su staging, nel campo _groq).
          const cfMsg = cfErr instanceof Error ? cfErr.message : String(cfErr);
          console.error(`[entity-chat] fallback Workers AI fallito: ${cfMsg.slice(0, 300)}`);
          dbg.fallbackError = cfMsg.slice(0, 300);
          // Se anche il fallback fallisce, all'utente serve il motivo originale (Groq saturo → attesa breve).
          throw groqErr instanceof GroqBusyError ? groqErr : cfErr;
        }
      }
    }
  } catch (err) {
    if (err instanceof GroqBusyError) {
      // F2: servizio AI saturo (limite token/min di Groq). 429 con attesa suggerita: il pannello
      // mostra il conto alla rovescia invece di un errore generico.
      console.warn(`[entity-chat] Groq saturo — retryAfter ${err.retryAfter}s`);
      return new Response(JSON.stringify({
        error: 'ai_busy', message: 'Assistente molto richiesto, riprova tra poco.', retryAfter: err.retryAfter, endpoint: 'entity-chat',
        ...(isStaging ? { _groq: dbg } : {}),
      }), { status: 429, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Retry-After': String(err.retryAfter) } });
    }
    return jsonRes({ error: `AI call failed: ${err instanceof Error ? err.message : String(err)}` }, 502);
  }

  // Plain-text path: return prose directly without JSON parsing
  if (isAnalysis) {
    return jsonRes({ ok: true, model: usedModel, data: { answer: raw.trim(), suggestions: [] }, usage, ...(isStaging ? { _groq: dbg } : {}) });
  }

  try {
    const parsed = extractChatJSON(raw);
    return jsonRes({ ok: true, model: usedModel, data: parsed, usage, ...(isStaging ? { _groq: dbg } : {}) });
  } catch {
    // F1: il modello ha risposto in prosa invece che in JSON. Il testo è comunque una risposta
    // valida: lo restituiamo così com'è (senza suggerimenti) invece di far fallire la chat con un 502.
    const text = raw.trim();
    if (text) {
      console.warn(`[entity-chat] risposta non-JSON dal modello (${usedModel}) — fallback prosa, ${text.length} caratteri`);
      return jsonRes({ ok: true, model: usedModel, data: { answer: text, suggestions: [] }, usage, ...(isStaging ? { _groq: dbg } : {}) });
    }
    return jsonRes({ error: 'AI returned empty response', model: usedModel }, 502);
  }
};
