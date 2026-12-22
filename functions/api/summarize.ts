// POST /api/summarize — AI historical briefing for the Time Machine
// AI_MODEL env var controls the backend:
//   'cloudflare-ai' (default) → Workers AI Llama 3 (free, requires AI binding)
//   'claude-haiku'            → Anthropic claude-haiku-5-5 (requires ANTHROPIC_API_KEY)
//   'gpt-4o-mini'             → OpenAI gpt-4o-mini (requires OPENAI_API_KEY)
/* eslint-disable @typescript-eslint/no-explicit-any */
import { checkRateLimit } from './_shared';

interface SummarizeEnv {
  AI?: { run: (model: string, opts: object) => Promise<{ response?: string; generated_text?: string }> };
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  AI_MODEL?: string;
  VIAGGIATORE_KV?: any;
  RATE_LIMITER?: import("./_shared").RateLimiterNamespace;
  RL_SUMMARIZE?: string;  // Rate limit soglia (default: 10 req/min)
}

interface EventSummary {
  title: string;
  year: number;
  category: string;
  description?: string;
}

interface PagesContext {
  request: Request;
  env: SummarizeEnv;
}

function cors(status = 200) {
  return new Response(null, {
    status,
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' },
  });
}
function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

function fmtYear(year: number, it: boolean) {
  const abs = Math.abs(year);
  if (abs >= 1e9) return `${(abs / 1e9).toFixed(1)} ${it ? 'miliardi di anni fa' : 'billion years ago'}`;
  if (abs >= 1e6) return `${(abs / 1e6).toFixed(0)} ${it ? 'milioni di anni fa' : 'million years ago'}`;
  const era = year < 0 ? (it ? 'a.C.' : 'BC') : (it ? 'd.C.' : 'AD');
  return `${abs.toLocaleString('it')} ${era}`;
}

function buildPrompt(year: number, events: EventSummary[], locale: string, place?: string): string {
  const it = locale === 'it';
  const yearLabel = fmtYear(year, it);
  const ctx = events.slice(0, 25).map(e => {
    const y = fmtYear(e.year, it);
    return `- ${e.title} (${y}, ${e.category})`;
  }).join('\n');

  const placeHint = place
    ? (it ? ` Il viaggiatore è atterrato vicino a ${place}, ma la panoramica deve coprire l'intera epoca nel mondo.`
           : ` The traveler landed near ${place}, but the overview must cover the entire era worldwide.`)
    : '';

  // Esempio neutro e geograficamente vario per non condizionare il modello
  const example = it
    ? `{"dove":"Descrizione evocativa dell'era (2-3 frasi, mondo intero, presente indicativo).","top5":["Suggerimento globale 1","Suggerimento locale se rilevante","Suggerimento interdisciplinare 3","Suggerimento 4","Suggerimento 5"],"connessioni":"Come questi eventi hanno influenzato il futuro (2-3 frasi, prospettiva mondiale)."}`
    : `{"dove":"Evocative description of the era (2-3 sentences, worldwide, present tense).","top5":["Global suggestion 1","Local suggestion if relevant","Interdisciplinary suggestion 3","Suggestion 4","Suggestion 5"],"connessioni":"How these events shaped the future (2-3 sentences, global perspective)."}`;

  return it
    ? `Sei un narratore storico globale. L'anno è ${yearLabel}.${placeHint}

Regole:
- "dove": descrivi l'era nel suo complesso a livello mondiale, non solo un luogo
- "top5": 5 esperienze imperdibili sparpagliate per il mondo (max 1 sul luogo locale se rilevante)
- "connessioni": come questa epoca ha plasmato il futuro in modo non ovvio

Eventi di riferimento:
${ctx}

Rispondi SOLO con JSON valido, nessun testo prima o dopo, nessun markdown:
${example}`
    : `You are a global historical narrator. The year is ${yearLabel}.${placeHint}

Rules:
- "dove": describe the era as a whole worldwide, not just one location
- "top5": 5 unmissable experiences spread across the world (max 1 local if relevant)
- "connessioni": how this era shaped the future in non-obvious ways

Reference events:
${ctx}

Reply ONLY with valid JSON, no text before or after, no markdown:
${example}`;
}

async function callCloudflareAI(env: SummarizeEnv, prompt: string): Promise<string> {
  if (!env.AI) throw new Error('AI binding not configured');
  const result = await env.AI.run('@cf/deepseek-ai/deepseek-v4.1-flash-1017', {
    messages: [
      { role: 'system', content: 'You are a JSON API. Output only raw JSON, no markdown fences, no explanation.' },
      { role: 'user', content: prompt },
    ],
    max_tokens: 1400,
  });
  return result.response ?? result.generated_text ?? '';
}

async function callClaudeHaiku(env: SummarizeEnv, prompt: string): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-haiku-5-5',
      max_tokens: 700,
      system: 'Respond only with valid JSON. No markdown. No explanation.',
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const data = await res.json() as { content: Array<{ text: string }> };
  return data.content[0].text;
}

async function callGPT4oMini(env: SummarizeEnv, prompt: string): Promise<string> {
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not set');
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      max_tokens: 700,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Respond only with valid JSON. No markdown.' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}`);
  const data = await res.json() as { choices: Array<{ message: { content: string } }> };
  return data.choices[0].message.content;
}

function extractJSON(raw: string): Record<string, unknown> {
  // Rimuove eventuali fence markdown ```json ... ```
  const stripped = raw.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  // Estrae il primo oggetto JSON (alcuni modelli aggiungono testo prima/dopo)
  const match = stripped.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('No JSON found in response');
  try {
    return JSON.parse(match[0]);
  } catch {
    // Tenta di correggere virgole finali prima di rilanciare
    const fixed = match[0].replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(fixed);
  }
}

export const onRequestOptions = async (): Promise<Response> => cors();

export const onRequestPost = async (context: PagesContext): Promise<Response> => {
  const rl = await checkRateLimit(context.request, 'summarize', context.env, parseInt(context.env.RL_SUMMARIZE ?? '10'), 60);
  if (rl) return rl;

  let body: { year?: number; events?: EventSummary[]; locale?: string; place?: string };
  try {
    body = await context.request.json() as typeof body;
  } catch {
    return jsonRes({ error: 'Invalid JSON body' }, 400);
  }

  const { year, events = [], locale = 'it', place } = body;
  if (year === undefined || !Number.isFinite(year)) {
    return jsonRes({ error: 'year is required' }, 400);
  }

  const prompt = buildPrompt(year, events, locale, place);
  const model  = context.env.AI_MODEL ?? 'cloudflare-ai';

  let raw: string;
  try {
    if (model === 'claude-haiku') {
      raw = await callClaudeHaiku(context.env, prompt);
    } else if (model === 'gpt-4o-mini') {
      raw = await callGPT4oMini(context.env, prompt);
    } else {
      raw = await callCloudflareAI(context.env, prompt);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonRes({ error: `AI call failed: ${msg}` }, 502);
  }

  try {
    const parsed = extractJSON(raw);
    return jsonRes({ ok: true, model, data: parsed });
  } catch {
    return jsonRes({ error: 'AI returned invalid JSON', raw: raw.slice(0, 400) }, 502);
  }
};
