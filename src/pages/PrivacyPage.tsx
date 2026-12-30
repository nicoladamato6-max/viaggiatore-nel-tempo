import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CONTROLLER, isControllerComplete } from '../data/privacyController';
import './PrivacyPage.css';

// Informativa sul trattamento dei dati personali (GDPR art. 13). Italiano e inglese.
// Il testo descrive i trattamenti REALI del sito: se cambia il codice (nuovo fornitore, nuovo dato raccolto,
// nuova conservazione) va aggiornato qui E in docs/ADMIN_GUIDE.md §3.5. Va riletto da un legale prima della pubblicazione.

type Lang = 'it' | 'en';

interface Row { data: [string, string]; purpose: [string, string]; basis: [string, string]; keep: [string, string] }

const ROWS: Row[] = [
  {
    data:    ['Account: email, password (conservata solo in forma cifrata da Supabase Auth), data del consenso alla privacy, ruolo.',
              'Account: email, password (stored only in encrypted form by Supabase Auth), date of privacy consent, role.'],
    purpose: ['Creare e gestire il tuo account.', 'Creating and managing your account.'],
    basis:   ['Contratto (art. 6.1.b GDPR).', 'Contract (art. 6(1)(b) GDPR).'],
    keep:    ['Fino alla cancellazione dell\'account, che puoi fare in qualsiasi momento dal profilo ed e\' immediata.',
              'Until you delete your account, which you can do at any time from your profile and takes effect immediately.'],
  },
  {
    data:    ['Registro degli accessi: identificativo utente, browser (user agent), data e ora del login.',
              'Access log: user identifier, browser (user agent), date and time of login.'],
    purpose: ['Sicurezza e diagnosi dei problemi di accesso.', 'Security and troubleshooting of login problems.'],
    basis:   ['Legittimo interesse (art. 6.1.f).', 'Legitimate interest (art. 6(1)(f)).'],
    keep:    ['[DA DEFINIRE: oggi non c\'e\' cancellazione automatica; fissare un periodo, per esempio 12 mesi]. Alla cancellazione dell\'account il collegamento con te viene rimosso.',
              '[TO BE DEFINED: there is currently no automatic deletion; set a period, e.g. 12 months]. When you delete your account the link to you is removed.'],
  },
  {
    data:    ['Ricerche (solo se dai il consenso): testo cercato, risultato scelto, data.',
              'Searches (only if you consent): search text, chosen result, date.'],
    purpose: ['Capire cosa cercano gli utenti per migliorare il servizio.', 'Understanding what users look for in order to improve the service.'],
    basis:   ['Consenso (art. 6.1.a), facoltativo e revocabile in ogni momento dal profilo.', 'Consent (art. 6(1)(a)), optional and revocable at any time from your profile.'],
    keep:    ['90 giorni, poi cancellate automaticamente. Puoi cancellarle prima dal profilo.', '90 days, then deleted automatically. You can delete them earlier from your profile.'],
  },
  {
    data:    ['Consumo dell\'assistente AI: contatori mensili (domande, analisi automatiche).', 'AI assistant usage: monthly counters (questions, automatic analyses).'],
    purpose: ['Quota di uso equo e controllo dei costi.', 'Fair-use quota and cost control.'],
    basis:   ['Legittimo interesse (art. 6.1.f).', 'Legitimate interest (art. 6(1)(f)).'],
    keep:    ['Finche\' esiste l\'account.', 'As long as the account exists.'],
  },
  {
    data:    ['Domande all\'assistente AI: il testo che scrivi e il contesto dell\'evento che stai guardando.', 'Questions to the AI assistant: the text you write and the context of the event you are viewing.'],
    purpose: ['Generare la risposta.', 'Generating the answer.'],
    basis:   ['Esecuzione del servizio richiesto (art. 6.1.b).', 'Performance of the requested service (art. 6(1)(b)).'],
    keep:    ['Non le salviamo nel nostro database. Sono inviate ai fornitori di AI indicati sotto, che le trattano secondo le proprie condizioni. Non scrivere dati personali o sensibili nelle domande.',
              'We do not store them in our database. They are sent to the AI providers listed below, who process them under their own terms. Please do not write personal or sensitive data in your questions.'],
  },
  {
    data:    ['Dati tecnici di connessione: indirizzo IP, indirizzo richiesto, orario.', 'Technical connection data: IP address, requested address, time.'],
    purpose: ['Prevenire abusi e sovraccarichi (limite di richieste).', 'Preventing abuse and overload (request limits).'],
    basis:   ['Legittimo interesse (art. 6.1.f).', 'Legitimate interest (art. 6(1)(f)).'],
    keep:    ['Contatori temporanei; un elenco a rotazione conserva solo gli ultimi 100 blocchi con IP, indirizzo e orario.', 'Temporary counters; a rolling list keeps only the last 100 blocking events with IP, address and time.'],
  },
  {
    data:    ['Errori tecnici (Sentry, server in Germania): messaggio di errore, browser, pagina senza parametri. Non inviamo email, nome utente o indirizzo IP.',
              'Technical errors (Sentry, servers in Germany): error message, browser, page without parameters. We do not send email, user name or IP address.'],
    purpose: ['Correggere i malfunzionamenti.', 'Fixing malfunctions.'],
    basis:   ['Legittimo interesse (art. 6.1.f).', 'Legitimate interest (art. 6(1)(f)).'],
    keep:    ['30 giorni.', '30 days.'],
  },
];

interface Recipient { name: string; it: string; en: string }

const RECIPIENTS: Recipient[] = [
  { name: 'Supabase', it: 'autenticazione e database (account, profili, log). Infrastruttura AWS: regione [DA VERIFICARE: oggi Stati Uniti; migrazione in UE prevista].', en: 'authentication and database (accounts, profiles, logs). AWS infrastructure: region [TO BE VERIFIED: currently United States; EU migration planned].' },
  { name: 'Cloudflare', it: 'hosting del sito, rete di distribuzione, sicurezza, funzioni server e (come ripiego) modelli AI Workers AI.', en: 'site hosting, content delivery network, security, server functions and (as a fallback) Workers AI models.' },
  { name: 'Groq, Anthropic', it: 'elaborazione AI delle domande all\'assistente e dei riassunti.', en: 'AI processing of assistant questions and summaries.' },
  { name: 'Sentry', it: 'segnalazione degli errori tecnici (data center in Germania).', en: 'technical error reporting (data center in Germany).' },
  { name: 'Esri, MapTiler', it: 'immagini satellitari e rilievo del terreno: il tuo browser li contatta direttamente e ricevono il tuo indirizzo IP.', en: 'satellite imagery and terrain: your browser contacts them directly and they receive your IP address.' },
  { name: 'Wikipedia, Wikimedia, Wikidata, OpenStreetMap (Nominatim)', it: 'testi, immagini e ricerca dei luoghi: il tuo browser li contatta direttamente.', en: 'texts, images and place search: your browser contacts them directly.' },
  { name: 'Google Fonts', it: 'caratteri del sito: il tuo browser li scarica da Google, che riceve il tuo indirizzo IP.', en: 'site fonts: your browser downloads them from Google, which receives your IP address.' },
];

export function PrivacyPage() {
  const [lang, setLang] = useState<Lang>(() => (new URLSearchParams(window.location.search).get('lang') === 'en' ? 'en' : 'it'));
  const t = (it: string, en: string) => (lang === 'it' ? it : en);
  const ix = lang === 'it' ? 0 : 1;
  const complete = isControllerComplete();

  return (
    <div className="pv-root">
      <header className="pv-top">
        <Link to="/" className="pv-back">← {t('Torna al sito', 'Back to the site')}</Link>
        <div className="pv-lang" role="group" aria-label="Language">
          <button className={lang === 'it' ? 'pv-lang--on' : ''} onClick={() => setLang('it')}>IT</button>
          <button className={lang === 'en' ? 'pv-lang--on' : ''} onClick={() => setLang('en')}>EN</button>
        </div>
      </header>

      <main className="pv-main">
        {!complete && (
          <div className="pv-draft" role="alert">
            {t('BOZZA — i dati del titolare del trattamento sono ancora segnaposto. Questa pagina non e\' pubblicata in produzione.',
               'DRAFT — the data controller details are still placeholders. This page is not published in production.')}
          </div>
        )}

        <h1>{t('Informativa sulla privacy', 'Privacy Policy')}</h1>
        <p className="pv-date">{t('Ultimo aggiornamento', 'Last updated')}: {CONTROLLER.updatedAt}</p>
        <p>
          {t('Questa informativa spiega quali dati personali tratta "Viaggiatore nel Tempo", perche\' e per quanto tempo (artt. 13-14 del Regolamento UE 2016/679, "GDPR").',
             'This policy explains which personal data "Viaggiatore nel Tempo" processes, why and for how long (arts. 13-14 of Regulation (EU) 2016/679, "GDPR").')}
        </p>

        <h2>1. {t('Titolare del trattamento', 'Data controller')}</h2>
        <ul className="pv-list">
          <li><strong>{t('Titolare', 'Controller')}:</strong> {CONTROLLER.name}</li>
          <li><strong>{t('Indirizzo', 'Address')}:</strong> {CONTROLLER.address}</li>
          <li><strong>{t('Contatto privacy', 'Privacy contact')}:</strong> {CONTROLLER.email}</li>
          <li><strong>{t('Partita IVA', 'VAT number')}:</strong> {CONTROLLER.vatId}</li>
        </ul>

        <h2>2. {t('Quali dati trattiamo', 'What data we process')}</h2>
        <p>{t('Non vendiamo i tuoi dati e non li usiamo per pubblicita\' o profilazione.', 'We do not sell your data and do not use it for advertising or profiling.')}</p>
        <div className="pv-tablewrap">
          <table className="pv-table">
            <thead>
              <tr>
                <th>{t('Dati', 'Data')}</th><th>{t('Perche\'', 'Why')}</th><th>{t('Base giuridica', 'Legal basis')}</th><th>{t('Conservazione', 'Retention')}</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r, i) => (
                <tr key={i}><td>{r.data[ix]}</td><td>{r.purpose[ix]}</td><td>{r.basis[ix]}</td><td>{r.keep[ix]}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>{t('Puoi usare il sito consultando la mappa senza registrarti; i dati degli account e delle ricerche riguardano solo chi si registra.',
              'You can browse the map without registering; account and search data only concern registered users.')}</p>

        <h2>3. {t('A chi comunichiamo i dati', 'Who receives the data')}</h2>
        <ul className="pv-list">
          {RECIPIENTS.map(r => (<li key={r.name}><strong>{r.name}</strong>: {lang === 'it' ? r.it : r.en}</li>))}
        </ul>
        <p>
          {t('Alcuni fornitori hanno sede negli Stati Uniti. Il trasferimento si basa sul Data Privacy Framework UE-USA o sulle clausole contrattuali standard della Commissione europea [DA VERIFICARE con i contratti di trattamento dei dati di ciascun fornitore].',
             'Some providers are based in the United States. Transfers rely on the EU-US Data Privacy Framework or the European Commission\'s standard contractual clauses [TO BE VERIFIED against each provider\'s data processing agreement].')}
        </p>

        <h2>4. {t('Cookie e archiviazione nel browser', 'Cookies and browser storage')}</h2>
        <p>
          {t('Non usiamo cookie di profilazione, pubblicita\' o analisi. Il browser conserva solo dati tecnici necessari: la sessione di accesso (per tenerti collegato) e le tue preferenze. Per questo non serve un banner per i cookie.',
             'We do not use profiling, advertising or analytics cookies. Your browser only stores strictly necessary technical data: the login session (to keep you signed in) and your preferences. For this reason no cookie banner is needed.')}
        </p>

        <h2>5. {t('Ricerca vocale', 'Voice search')}</h2>
        <p>
          {t('Se usi il microfono, il riconoscimento vocale e\' fornito dal tuo browser (Chrome ed Edge possono inviare l\'audio ai server del produttore del browser). Il nostro sito non registra l\'audio.',
             'If you use the microphone, speech recognition is provided by your browser (Chrome and Edge may send the audio to the browser vendor\'s servers). Our site does not record the audio.')}
        </p>

        <h2>6. {t('I tuoi diritti', 'Your rights')}</h2>
        <p>
          {t('Puoi chiedere l\'accesso ai tuoi dati, la rettifica, la cancellazione, la limitazione, la portabilita\' e opporti al trattamento. Puoi revocare il consenso alle ricerche e cancellare le tue ricerche, e cancellare l\'intero account, direttamente dal tuo profilo nell\'app. Per le altre richieste scrivi a ',
             'You may request access to your data, rectification, erasure, restriction, portability, and object to processing. You can withdraw your consent to searches, delete your searches and delete your whole account directly from your profile in the app. For other requests write to ')}
          <strong>{CONTROLLER.email}</strong>.
          {' '}
          {t('Hai anche il diritto di proporre reclamo al Garante per la protezione dei dati personali (garanteprivacy.it).',
             'You also have the right to lodge a complaint with the Italian data protection authority (garanteprivacy.it) or your local authority.')}
        </p>

        <h2>7. {t('Minori', 'Minors')}</h2>
        <p>
          {t('Il servizio non e\' destinato a chi ha meno di [DA DECIDERE: 14] anni. Se pensi che un minore si sia registrato, scrivici e cancelleremo l\'account.',
             'The service is not intended for people under [TO BE DECIDED: 14] years of age. If you believe a minor has registered, contact us and we will delete the account.')}
        </p>

        <h2>8. {t('Sicurezza', 'Security')}</h2>
        <p>
          {t('Il sito usa HTTPS, le password sono gestite in forma cifrata da Supabase, l\'accesso ai dati e\' limitato da regole per riga (RLS) e le chiavi segrete non sono nel codice del sito. Nessun sistema e\' sicuro al 100%: in caso di violazione dei dati personali che ti riguardi ti informeremo come richiesto dalla legge.',
             'The site uses HTTPS, passwords are handled in encrypted form by Supabase, data access is restricted by row-level security rules (RLS) and secret keys are not in the site code. No system is 100% secure: in the event of a personal data breach affecting you we will inform you as required by law.')}
        </p>

        <h2>9. {t('Contenuti generati dall\'AI', 'AI-generated content')}</h2>
        <p>
          {t('Le risposte dell\'assistente sono generate da modelli di intelligenza artificiale e potrebbero contenere inesattezze: verifica sempre le informazioni importanti. Nessuna decisione che produca effetti giuridici su di te e\' presa in modo automatizzato.',
             'The assistant\'s answers are generated by artificial intelligence models and may contain inaccuracies: always verify important information. No decision producing legal effects on you is taken by automated means.')}
        </p>

        <h2>10. {t('Modifiche', 'Changes')}</h2>
        <p>
          {t('Se i trattamenti cambiano, aggiorniamo questa pagina e la data in alto; per le modifiche importanti ti avvisiamo.',
             'If processing changes we will update this page and the date above; for important changes we will notify you.')}
        </p>
      </main>
    </div>
  );
}
