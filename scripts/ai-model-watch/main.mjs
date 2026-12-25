// Controllo giornaliero dei modelli AI (G2 fase 2). Lanciato da .github/workflows/ai-model-watch.yml.
//
// 1. Chiede a /api/ai-health lo stato dei modelli del registro. Se qualcuno e' ritirato/in errore apre (o aggiorna)
//    UNA Issue con etichetta "ai-model-watch"; quando tutto rientra la chiude.
// 2. Chiede il catalogo dei fornitori, prova a rotazione pochi modelli nuovi e, se uno supera la prova di qualita'
//    (JSON valido + risposta corretta in italiano), apre una Pull Request verso staging che lo AGGIUNGE IN CODA al registro.
//    Mai riordini, mai modifiche a modelli approvati, mai deploy: l'approvazione resta a una persona.
//
// Variabili: AI_HEALTH_SECRET (obbligatoria in produzione), AI_WATCH_BASE_URL (default produzione),
// AI_WATCH_BASIC ("utente:password", per provare contro staging), DRY_RUN=1 (non scrive nulla su GitHub),
// AI_WATCH_MAX_PROBES (default 3 per fornitore), AI_WATCH_MAX_OPEN_PRS (default 2), AI_WATCH_RETRY_MS (default 30000).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { appendToRegistry, branchFor, findProblems, isSafeModelId, problemsKey, renderIssueBody, renderPrBody, rotate } from './lib.mjs';

const BASE = (process.env.AI_WATCH_BASE_URL || 'https://viaggiatore-nel-tempo.pages.dev').replace(/\/$/, '');
const SECRET = process.env.AI_HEALTH_SECRET || '';
const BASIC = process.env.AI_WATCH_BASIC || '';
const DRY = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');
const MAX_PROBES = parseInt(process.env.AI_WATCH_MAX_PROBES || '3', 10);
const MAX_OPEN_PRS = parseInt(process.env.AI_WATCH_MAX_OPEN_PRS || '2', 10);
const RETRY_MS = parseInt(process.env.AI_WATCH_RETRY_MS || '30000', 10);
const REGISTRY_FILE = 'functions/api/_models.ts';
const LABEL = 'ai-model-watch';

const summary = [];
const say = (line = '') => { console.log(line); summary.push(line); };

function headers() {
  const h = {};
  if (SECRET) h['X-Health-Secret'] = SECRET;
  if (BASIC) h.Authorization = 'Basic ' + Buffer.from(BASIC).toString('base64');
  return h;
}

async function api(path, timeoutMs = 120000) {
  const res = await fetch(BASE + path, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non JSON */ }
  return { status: res.status, json, text };
}

function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'inherit'] });
}
function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

async function getHealth() {
  let r = await api('/api/ai-health');
  if (r.status === 404) throw new Error('/api/ai-health risponde 404: AI_HEALTH_SECRET non impostata nell\'ambiente controllato (Cloudflare Pages produzione) oppure deploy non ancora fatto.');
  if (r.status === 401) throw new Error('/api/ai-health risponde 401: il segreto nei GitHub Secrets non coincide con AI_HEALTH_SECRET di Cloudflare.');
  if (r.status !== 200 || !r.json?.results) throw new Error(`/api/ai-health: risposta inattesa (HTTP ${r.status}): ${r.text.slice(0, 200)}`);
  // Un errore isolato puo' essere passeggero: se c'e' qualcosa che non va si riprova una volta dopo una pausa.
  if (findProblems(r.json).length) {
    say(`Prima lettura con problemi (${findProblems(r.json).map(p => p.id).join(', ')}): nuova prova tra ${Math.round(RETRY_MS / 1000)} s.`);
    await new Promise(res => setTimeout(res, RETRY_MS));
    const r2 = await api('/api/ai-health');
    if (r2.status === 200 && r2.json?.results) r = r2;
  }
  return r.json;
}

function ensureLabel() {
  if (DRY) return;
  try { gh(['label', 'create', LABEL, '--color', 'fbca04', '--description', 'Controllo automatico dei modelli AI', '--force']); } catch { /* gia' esiste o permessi */ }
}

function handleIssue(health) {
  const problems = findProblems(health);
  const open = JSON.parse(gh(['issue', 'list', '--label', LABEL, '--state', 'open', '--json', 'number,body', '--limit', '1']) || '[]')[0];
  if (problems.length) {
    const key = problemsKey(problems);
    say(`Problemi: ${problems.map(p => `${p.id} (${p.status})`).join(', ')}`);
    if (open && open.body.includes(`ai-model-watch-state:${key} `)) { say(`Issue #${open.number} gia' aggiornata: nessuna modifica.`); return; }
    const body = renderIssueBody(health, problems);
    if (DRY) { say(`[dry-run] ${open ? `aggiornerei l'Issue #${open.number}` : 'aprirei una Issue'} con questo contenuto:\n${body}`); return; }
    if (open) {
      gh(['issue', 'edit', String(open.number), '--body-file', '-'], body);
      gh(['issue', 'comment', String(open.number), '--body', `Situazione cambiata: ${problems.map(p => `\`${p.id}\``).join(', ')}.`]);
      say(`Issue #${open.number} aggiornata.`);
    } else {
      const title = `Modelli AI da rivedere: ${problems.map(p => p.id).join(', ')}`.slice(0, 120);
      const url = gh(['issue', 'create', '--title', title, '--label', LABEL, '--body-file', '-'], body).trim();
      say(`Issue aperta: ${url}`);
    }
  } else {
    say('Tutti i modelli del registro rispondono.');
    if (open) {
      if (DRY) { say(`[dry-run] chiuderei l'Issue #${open.number}`); return; }
      gh(['issue', 'comment', String(open.number), '--body', 'Tutti i modelli del registro rispondono di nuovo: chiudo.']);
      gh(['issue', 'close', String(open.number)]);
      say(`Issue #${open.number} chiusa.`);
    }
  }
}

async function discover() {
  const cat = await api('/api/ai-health?catalog=1');
  if (cat.status !== 200 || !cat.json) { say(`Catalogo non disponibile (HTTP ${cat.status}): salto la ricerca di modelli nuovi.`); return; }
  for (const n of cat.json.notes ?? []) say(`Nota catalogo: ${n}`);

  const prs = JSON.parse(gh(['pr', 'list', '--state', 'all', '--limit', '200', '--json', 'headRefName,state']) || '[]').filter(p => p.headRefName.startsWith('ai-model-watch/'));
  const seen = new Set(prs.map(p => p.headRefName));
  const openPrs = prs.filter(p => p.state === 'OPEN').length;
  if (openPrs >= MAX_OPEN_PRS) { say(`Ci sono gia' ${openPrs} proposte aperte: non ne cerco altre finche' non vengono decise.`); return; }

  const day = Math.floor(Date.now() / 86400000);
  const targets = [];
  for (const [provider, list] of [['groq', cat.json.groq ?? []], ['workers-ai', cat.json.workersAi ?? []]]) {
    const fresh = list.filter(id => isSafeModelId(id) && !seen.has(branchFor(provider, id)));
    say(`${provider}: ${list.length} candidati nel catalogo, ${fresh.length} mai proposti.`);
    for (const id of rotate(fresh, MAX_PROBES, day)) targets.push({ provider, id });
  }

  for (const { provider, id } of targets) {
    const r = await api(`/api/ai-health?probe=${provider}:${encodeURIComponent(id)}`);
    const p = r.json;
    if (r.status !== 200 || !p) { say(`- ${provider} ${id}: prova non riuscita (HTTP ${r.status})`); continue; }
    const good = p.status === 'ok' && p.jsonValid && p.correct && p.ms <= 15000;
    say(`- ${provider} ${id}: ${p.status}, ${p.ms} ms, JSON ${p.jsonValid ? 'valido' : 'NON valido'}, risposta ${p.correct ? 'corretta' : 'SBAGLIATA'} -> ${good ? 'PROPONIBILE' : 'scartato'}`);
    if (!good) continue;
    const branch = branchFor(provider, id);
    if (DRY) { say(`[dry-run] aprirei la PR ${branch} verso staging`); return; }
    git(['fetch', 'origin', 'staging']);
    git(['switch', '-c', branch, 'origin/staging']);
    writeFileSync(REGISTRY_FILE, appendToRegistry(readFileSync(REGISTRY_FILE, 'utf8'), provider === 'groq' ? 'groq' : 'workersAi', id));
    git(['add', REGISTRY_FILE]);
    git(['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', `feat: proposta modello AI ${id} (${provider}) in coda al registro\n\nTrovato dal controllo giornaliero ai-model-watch.`]);
    git(['push', '--force', 'origin', branch]);              // solo branch ai-model-watch/*: permette di ripetere un tentativo fallito
    let url;
    try {
      url = gh(['pr', 'create', '--base', 'staging', '--head', branch, '--title', `Proposta modello AI: ${id}`, '--label', LABEL, '--body-file', '-'], renderPrBody(provider, id, p)).trim();
    } catch (e) {
      throw new Error(`creazione della Pull Request non riuscita. Se l'errore dice che le Actions non possono creare Pull Request: Settings > Actions > General > spuntare "Allow GitHub Actions to create and approve pull requests". Il branch ${branch} e' gia' stato pubblicato. Dettaglio: ${e instanceof Error ? e.message : String(e)}`);
    }
    say(`Pull Request aperta: ${url}`);
    return;                                  // al massimo una proposta per giro
  }
  say('Nessun modello nuovo da proporre oggi.');
}

try {
  say(`Controllo modelli AI su ${BASE}${DRY ? ' (dry-run)' : ''}`);
  const health = await getHealth();
  say(`Stato: Groq in uso ${health.summary?.groqPrimaryInUse ?? 'nessuno'}, Workers AI in uso ${health.summary?.workersAiPrimaryInUse ?? 'nessuno'}.`);
  ensureLabel();
  handleIssue(health);
  await discover();
} catch (e) {
  say(`ERRORE: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Controllo modelli AI\n\n' + summary.map(l => `- ${l}`).join('\n') + '\n');
}
