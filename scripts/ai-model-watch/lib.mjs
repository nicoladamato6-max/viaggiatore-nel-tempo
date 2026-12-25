// Funzioni pure del controllo giornaliero dei modelli AI (G2 fase 2). Nessuna rete, nessun processo: si collaudano da sole.

const SAFE_ID = /^[A-Za-z0-9@._/:-]{1,100}$/;

export function isSafeModelId(id) {
  return typeof id === 'string' && SAFE_ID.test(id);
}

/** Modelli da segnalare: ritirati (gone) oppure in errore. "busy" (limite di richieste) e "ok" non sono problemi. */
export function findProblems(health) {
  return (health?.results ?? []).filter(r => r.status === 'gone' || r.status === 'error');
}

/** Impronta stabile dell'elenco dei problemi: serve a non riscrivere l'Issue ogni giorno se non e' cambiato nulla. */
export function problemsKey(problems) {
  return problems.map(p => `${p.provider}:${p.id}:${p.status}`).sort().join('|');
}

/** Sceglie n elementi a rotazione in base al giorno: in una settimana si scorre tutto il catalogo senza ripetere sempre gli stessi. */
export function rotate(list, n, day) {
  if (!list.length || n <= 0) return [];
  const sorted = [...list].sort();
  const start = (day * n) % sorted.length;
  const out = [];
  for (let i = 0; i < Math.min(n, sorted.length); i++) out.push(sorted[(start + i) % sorted.length]);
  return out;
}

/** Nome del branch per un modello proposto, es. ai-model-watch/groq-openai-gpt-oss-safeguard-20b */
export function branchFor(provider, id) {
  return `ai-model-watch/${provider}-${id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}`;
}

/** Aggiunge l'id IN CODA all'array del registro (mai in testa: un modello nuovo non prende il posto di uno approvato). */
export function appendToRegistry(src, key, id) {
  if (!isSafeModelId(id)) throw new Error(`id non sicuro: ${id}`);
  const re = new RegExp(`(\\b${key}:\\s*\\[)([\\s\\S]*?)(\\])`);
  const m = src.match(re);
  if (!m) throw new Error(`array "${key}" non trovato nel registro`);
  if (m[2].includes(`'${id}'`)) throw new Error(`${id} e' gia' nel registro`);
  const body = m[2];
  let next;
  if (body.includes('\n')) {
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const indent = (body.match(/\n([ \t]+)'/) ?? [null, '    '])[1];
    const closing = body.slice(body.lastIndexOf('\n') + 1);          // rientro della parentesi di chiusura
    let head = body.replace(/\s*$/, '');
    if (!head.endsWith(',')) head += ',';
    next = `${head}${eol}${indent}'${id}',${eol}${closing}`;
  } else {
    next = `${body.replace(/\s*$/, '')}, '${id}'`;
  }
  return src.replace(re, `$1${next}$3`);
}

const ICON = { ok: 'OK', busy: 'occupato (limite di richieste, non e\' un guasto)', gone: 'RITIRATO / non disponibile', error: 'ERRORE' };

export function renderIssueBody(health, problems) {
  const rows = (health.results ?? []).map(r => `| ${r.provider} | \`${r.id}\` | ${ICON[r.status] ?? r.status} | ${r.ms} ms | ${String(r.detail ?? '').replace(/\|/g, '/').slice(0, 120)} |`);
  const s = health.summary ?? {};
  return [
    `Controllo del ${health.checkedAt} su **${health.environment}**.`,
    '',
    `Modello Groq in uso: \`${s.groqPrimaryInUse ?? 'nessuno'}\` · Workers AI in uso: \`${s.workersAiPrimaryInUse ?? 'nessuno'}\``,
    '',
    '**Problemi:**',
    ...problems.map(p => `- \`${p.id}\` (${p.provider}): ${ICON[p.status]} — ${String(p.detail ?? '').slice(0, 160)}`),
    '',
    '| Fornitore | Modello | Stato | Tempo | Dettaglio |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    '**Il sito continua a funzionare:** i modelli ritirati sono in quarantena e le richieste passano in automatico al modello successivo del registro.',
    '',
    '**Cosa fare:** aprire `functions/api/_models.ts`, togliere il modello ritirato (o sostituirlo con uno verificato, vedi eventuali Pull Request `ai-model-watch/*`), provarlo su staging con `/api/ai-health` e promuovere in produzione dopo approvazione.',
    '',
    `<!-- ai-model-watch-state:${problemsKey(problems)} -->`,
  ].join('\n');
}

export function renderPrBody(provider, id, probe) {
  return [
    `Il controllo giornaliero ha trovato un modello nuovo nel catalogo di **${provider}** che supera la prova di qualita'.`,
    '',
    '| Modello | Stato | Tempo | JSON valido | Risposta corretta (Roma) |',
    '|---|---|---|---|---|',
    `| \`${id}\` | ${probe.status} | ${probe.ms} ms | ${probe.jsonValid ? 'si' : 'no'} | ${probe.correct ? 'si' : 'no'} |`,
    '',
    `Risposta di prova: \`${String(probe.sample ?? '').replace(/`/g, "'").slice(0, 120)}\``,
    '',
    '**Cosa cambia:** una sola riga in `functions/api/_models.ts`. Il modello e\' aggiunto **in coda** al registro: viene usato solo se quelli prima di lui non sono disponibili. Non sostituisce nessun modello approvato.',
    '',
    '**Prima del Merge:** la prova controlla solo che il modello risponda e produca JSON valido. Verificare a mano che sia adatto (dimensione, lingua, specializzazione): un modello piccolo o specializzato in un\'altra lingua puo\' superarla ma rispondere male alle domande di storia.',
    '',
    '**Come procedere**',
    '1. Fare Merge su `staging` (deploy automatico su staging, mai su produzione).',
    '2. Su staging aprire `/api/ai-health`: tutti i modelli devono essere `ok`. Provare la chat.',
    '3. Se va bene, dare l\'approvazione alla promozione in produzione (workflow "Promuovi staging -> produzione" o chiedendolo a Claude).',
    '',
    'Per rifiutare la proposta basta chiudere questa Pull Request: lo stesso modello non verra\' riproposto.',
  ].join('\n');
}
