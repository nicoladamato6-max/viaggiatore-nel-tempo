// GET /api/ai-health — controllo dello stato dei modelli AI del registro (G2).
//
// Prova con una richiesta brevissima ogni modello del registro (Groq e Workers AI) e riporta
// ok / gone (ritirato, inesistente, non disponibile nel piano) / busy / error, con i tempi.
// Aggiorna anche la quarantena: un modello "gone" viene messo in quarantena, uno "ok" viene riammesso.
//
// Altre due modalita' per il controllo giornaliero (GitHub Actions, .github/workflows/ai-model-watch.yml):
//   ?catalog=1                           candidati: modelli del catalogo dei fornitori NON ancora nel registro
//   ?probe=groq:<id> | workers-ai:<id>   prova di qualita' di UN candidato (risposta in italiano + JSON valido).
//                                        Non tocca la quarantena e non modifica nulla: serve solo a decidere se proporlo.
//
// Accesso: su staging basta il Basic Auth gia' attivo sull'ambiente; altrove serve l'header
// X-Health-Secret uguale alla variabile AI_HEALTH_SECRET (se non e' impostata l'endpoint e' spento: 404).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { MODELS, blockedModels, blockModel, clearModel, cfText, isModelGone, type ModelsEnv } from './_models';
import { QUALITY_PROMPT, groqCandidates, isSafeModelId, judgeQuality, workersAiCandidates } from './_discovery';

interface HealthEnv extends ModelsEnv {
  ENVIRONMENT?: string;
  GROQ_API_KEY?: string;
  AI_HEALTH_SECRET?: string;
}

type Status = 'ok' | 'gone' | 'busy' | 'error';
interface Probe { provider: 'groq' | 'workers-ai'; id: string; status: Status; ms: number; detail?: string }

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const PING = 'Rispondi solo con la parola: ok';

async function probeGroq(env: HealthEnv, id: string, prompt = PING, maxTokens = 64): Promise<Probe & { text?: string }> {
  const t = Date.now();
  if (!env.GROQ_API_KEY) return { provider: 'groq', id, status: 'error', ms: 0, detail: 'GROQ_API_KEY non impostata' };
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY.trim()}` },
      body: JSON.stringify({ model: id, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(15000),
    });
    const ms = Date.now() - t;
    if (res.ok) {
      const j = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
      const text = (j.choices?.[0]?.message?.content ?? '').trim();
      return { provider: 'groq', id, status: 'ok', ms, text, detail: text.slice(0, 40) || '(risposta vuota: modello a ragionamento con pochi token)' };
    }
    const body = await res.text();
    if (res.status === 429) return { provider: 'groq', id, status: 'busy', ms, detail: 'limite di richieste/token (non e\' un problema del modello)' };
    const msg = `Groq ${res.status}: ${body}`;
    return { provider: 'groq', id, status: isModelGone('groq', new Error(msg)) ? 'gone' : 'error', ms, detail: msg.slice(0, 200) };
  } catch (e) {
    return { provider: 'groq', id, status: 'error', ms: Date.now() - t, detail: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

async function probeWorkersAi(env: HealthEnv, id: string, prompt = PING, maxTokens = 64): Promise<Probe & { text?: string }> {
  const t = Date.now();
  if (!env.AI) return { provider: 'workers-ai', id, status: 'error', ms: 0, detail: 'binding AI non configurato' };
  try {
    const r = await Promise.race([
      env.AI.run(id, { messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 20000 ms')), 20000)),
    ]);
    const text = cfText(r).trim();
    return { provider: 'workers-ai', id, status: 'ok', ms: Date.now() - t, text, detail: text.slice(0, 40) || '(risposta vuota: modello a ragionamento con pochi token)' };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { provider: 'workers-ai', id, status: isModelGone('workers-ai', e) ? 'gone' : 'error', ms: Date.now() - t, detail: msg.slice(0, 200) };
  }
}

export const onRequestGet = async (context: { request: Request; env: HealthEnv }): Promise<Response> => {
  const { request, env } = context;
  const isStaging = env.ENVIRONMENT === 'staging';
  if (!isStaging) {
    if (!env.AI_HEALTH_SECRET) return new Response('Not found', { status: 404 });
    const given = request.headers.get('X-Health-Secret') ?? '';
    if (!sameSecret(given, env.AI_HEALTH_SECRET)) return json({ error: 'unauthorized' }, 401);
  }

  const url = new URL(request.url);

  // ?catalog=1 — candidati nuovi dai cataloghi dei fornitori.
  if (url.searchParams.get('catalog')) {
    const out: { groq: string[]; workersAi: string[]; notes: string[] } = { groq: [], workersAi: [], notes: [] };
    if (!env.GROQ_API_KEY) out.notes.push('GROQ_API_KEY non impostata');
    else {
      try {
        const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${env.GROQ_API_KEY.trim()}` }, signal: AbortSignal.timeout(15000) });
        if (r.ok) out.groq = groqCandidates(await r.json(), MODELS.groq);
        else out.notes.push(`catalogo Groq: HTTP ${r.status}`);
      } catch (e) { out.notes.push(`catalogo Groq: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const ai = env.AI as unknown as { models?: (p?: object) => Promise<unknown> } | undefined;
    if (typeof ai?.models !== 'function') out.notes.push('catalogo Workers AI non disponibile dal binding');
    else {
      try { out.workersAi = workersAiCandidates(await ai.models({ per_page: 100 }), MODELS.workersAi); }
      catch (e) { out.notes.push(`catalogo Workers AI: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return json(out);
  }

  // ?probe=<provider>:<id> — prova di qualita' di un solo candidato.
  const probeParam = url.searchParams.get('probe');
  if (probeParam) {
    const sep = probeParam.indexOf(':');
    const provider = probeParam.slice(0, sep);
    const id = probeParam.slice(sep + 1);
    if (sep < 0 || (provider !== 'groq' && provider !== 'workers-ai') || !isSafeModelId(id)) return json({ error: 'probe non valido: usare groq:<id> oppure workers-ai:<id>' }, 400);
    const r = provider === 'groq' ? await probeGroq(env, id, QUALITY_PROMPT, 400) : await probeWorkersAi(env, id, QUALITY_PROMPT, 400);
    const q = r.status === 'ok' ? judgeQuality(r.text ?? '') : { jsonValid: false, correct: false };
    return json({ provider, id, status: r.status, ms: r.ms, jsonValid: q.jsonValid, correct: q.correct, sample: (r.text ?? '').slice(0, 120), detail: r.status === 'ok' ? undefined : r.detail });
  }

  const ids = {
    groq: [...new Set([env.GROQ_MODEL?.trim(), ...MODELS.groq].filter((m): m is string => !!m))],
    workersAi: [...new Set([env.AI_FALLBACK_MODEL?.trim(), ...MODELS.workersAi].filter((m): m is string => !!m))],
  };
  // In serie: pochi modelli, e cosi' non si consuma il budget di richieste di Groq in un colpo solo.
  const results: Probe[] = [];
  for (const id of ids.groq) results.push(await probeGroq(env, id));
  for (const id of ids.workersAi) results.push(await probeWorkersAi(env, id));

  // La quarantena segue l'esito: ritirato -> in quarantena, funzionante -> riammesso.
  const before = await blockedModels(env);
  for (const r of results) {
    if (r.status === 'gone') await blockModel(env, r.id, r.detail ?? 'gone');
    else if (r.status === 'ok' && before.has(r.id)) await clearModel(env, r.id);
  }

  const gone = results.filter(r => r.status === 'gone').map(r => r.id);
  const okByProvider = (p: Probe['provider']) => results.filter(r => r.provider === p && r.status === 'ok').map(r => r.id);
  return json({
    checkedAt: new Date().toISOString(),
    environment: isStaging ? 'staging' : 'production',
    summary: {
      groqPrimaryInUse: okByProvider('groq')[0] ?? null,
      workersAiPrimaryInUse: okByProvider('workers-ai')[0] ?? null,
      gone,
      allHealthy: results.every(r => r.status === 'ok' || r.status === 'busy'),
    },
    results,
    quarantine: [...(await blockedModels(env)).entries()].map(([id, reason]) => ({ id, reason })),
  });
};
