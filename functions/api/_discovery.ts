/* eslint-disable @typescript-eslint/no-explicit-any */
// Scoperta di modelli nuovi (G2 fase 2): funzioni pure, senza rete, per poterle collaudare.
//
// Il catalogo dei fornitori contiene anche modelli che non servono alla chat (trascrizione audio, voce, moderazione,
// embedding, immagini). Qui si tengono solo i candidati plausibili; la prova vera (risposta in italiano + JSON valido)
// la fa /api/ai-health?probe=... e la decisione finale resta a una persona (Pull Request verso staging).

/** Id accettati: lettere, cifre e . _ - / : @ (nessun apice, spazio o altro: l'id finisce in codice e in nomi di branch). */
const SAFE_ID = /^[A-Za-z0-9@._/:-]{1,100}$/;

/** Modelli che non sono per la chat di testo. */
const NOT_CHAT = /whisper|tts|speech|playai|orpheus|guard|safeguard|moderation|embed|rerank|bge-|image|diffusion|flux|stable|vision|ocr|transcri|translat|classif|detr|resnet|aura|nova|melotts/i;

export function isSafeModelId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id);
}

/** Candidati Groq dal catalogo GET /openai/v1/models: attivi, sicuri, per la chat, non gia' nel registro. */
export function groqCandidates(catalog: unknown, registry: readonly string[]): string[] {
  const data = (catalog as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const known = new Set(registry);
  const out: string[] = [];
  for (const m of data as Array<Record<string, unknown>>) {
    const id = m?.id;
    if (!isSafeModelId(id) || known.has(id) || NOT_CHAT.test(id)) continue;
    if (m.active === false) continue;
    out.push(id);
  }
  return [...new Set(out)].sort();
}

/** Candidati Workers AI dal catalogo env.AI.models(): solo generazione di testo, non gia' nel registro. */
export function workersAiCandidates(catalog: unknown, registry: readonly string[]): string[] {
  if (!Array.isArray(catalog)) return [];
  const known = new Set(registry);
  const out: string[] = [];
  for (const m of catalog as Array<Record<string, any>>) {
    const id = m?.name ?? m?.id;
    if (!isSafeModelId(id) || !id.startsWith('@cf/') || known.has(id) || NOT_CHAT.test(id)) continue;
    const task = typeof m?.task === 'string' ? m.task : m?.task?.name;
    if (task && !/text generation/i.test(String(task))) continue;
    out.push(id);
  }
  return [...new Set(out)].sort();
}

/** Prova della qualita' minima: la risposta deve essere un JSON valido e, in italiano, dire "Roma". */
export const QUALITY_PROMPT =
  'Rispondi SOLO con un oggetto JSON valido, senza altro testo, di questa forma: {"capitale":"<nome>","lingua":"it"}. ' +
  'Qual e\' la capitale d\'Italia? Il valore di "capitale" va scritto in italiano.';

export interface Quality { jsonValid: boolean; correct: boolean }

export function judgeQuality(text: string): Quality {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return { jsonValid: false, correct: false };
  try {
    const o = JSON.parse(t.slice(a, b + 1)) as Record<string, unknown>;
    return { jsonValid: true, correct: typeof o.capitale === 'string' && /^\s*roma\s*$/i.test(o.capitale) };
  } catch {
    return { jsonValid: false, correct: false };
  }
}
