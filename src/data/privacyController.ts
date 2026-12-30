// Dati del TITOLARE DEL TRATTAMENTO mostrati nella Privacy Policy (/privacy).
//
// STATO: SEGNAPOSTO. Finche' i valori contengono "[DA COMPLETARE" la pagina /privacy NON e' visibile in produzione
// (rimanda alla home, come prima): resta visibile su staging e in locale, con un avviso di bozza.
// Da completare SOLO dopo aver chiarito con avvocato giuslavorista e commercialista chi e' il titolare
// (persona fisica, ditta individuale o societa'): vedi docs/ARCHITECTURE_OPTIMIZATION_PLAN.md, P30.
//
// Dopo la modifica: aggiornare anche CONTROLLER.updatedAt e far rileggere il testo da un legale.

import { detectEnvironment } from '../lib/monitoring';

export const PLACEHOLDER = '[DA COMPLETARE';

export interface Controller {
  name:      string;   // nome e cognome oppure ragione sociale
  address:   string;   // sede / indirizzo
  email:     string;   // contatto per esercitare i diritti
  vatId:     string;   // partita IVA (se presente; obbligatoria per l'attivita' commerciale)
  updatedAt: string;   // data dell'ultimo aggiornamento del testo (AAAA-MM-GG)
}

export const CONTROLLER: Controller = {
  name:      '[DA COMPLETARE: nome e cognome oppure ragione sociale]',
  address:   '[DA COMPLETARE: indirizzo / sede]',
  email:     '[DA COMPLETARE: email per le richieste privacy]',
  vatId:     '[DA COMPLETARE: partita IVA, se presente]',
  updatedAt: '2026-12-30',
};

/** true se nessun campo obbligatorio e' ancora un segnaposto (la partita IVA e' facoltativa nella fase gratuita). */
export function isControllerComplete(c: Controller = CONTROLLER): boolean {
  return [c.name, c.address, c.email].every(v => v.trim() !== '' && !v.includes(PLACEHOLDER));
}

/** La pagina /privacy si mostra in produzione solo con i dati del titolare completi; altrove (staging, locale) sempre. */
export function isPrivacyPageVisible(hostname: string, c: Controller = CONTROLLER): boolean {
  return isControllerComplete(c) || detectEnvironment(hostname) !== 'production';
}
