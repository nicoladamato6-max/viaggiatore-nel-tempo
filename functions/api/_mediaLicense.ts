// Licenze e attribuzioni dei media (A7+A8): funzioni pure, senza rete, per poterle collaudare.
//
// Ogni elemento mostrato nel pannello Media riporta FONTE (chi l'ha fornito) e LICENZA (con quali condizioni si puo' riusare).
// Le stringhe arrivano da API esterne: qui si ripuliscono (niente HTML, lunghezza limitata) e le licenze si riducono a una
// etichetta breve. "open" = riuso commerciale ammesso (CC0, pubblico dominio, CC BY, CC BY-SA); NC/ND e "tutti i diritti riservati" no.

export interface LicenseInfo { label: string; open: boolean }

/** Testo semplice: via tag HTML ed entita' comuni, spazi normalizzati, lunghezza limitata. Vuoto -> undefined. */
export function plainText(raw: unknown, max = 100): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return undefined;
  const t = first
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Etichetta della licenza da un URL (Creative Commons, rightsstatements.org) o da una sigla ("CC BY-SA 4.0", "CC0"). null = sconosciuta. */
export function licenseInfo(input: unknown): LicenseInfo | null {
  const first = Array.isArray(input) ? input[0] : input;
  if (typeof first !== 'string') return null;
  const s = first.trim();
  if (!s) return null;

  const cc = s.match(/creativecommons\.org\/licenses\/([a-z-]+)\/([0-9.]+)/i);
  if (cc) {
    const kind = cc[1].toLowerCase();
    return { label: `CC ${kind.toUpperCase()} ${cc[2]}`, open: kind === 'by' || kind === 'by-sa' };
  }
  if (/creativecommons\.org\/publicdomain\/zero\//i.test(s)) return { label: 'CC0', open: true };
  if (/creativecommons\.org\/publicdomain\/mark\//i.test(s)) return { label: 'Pubblico dominio', open: true };

  const rs = s.match(/rightsstatements\.org\/vocab\/([A-Za-z-]+)\//i);
  if (rs) {
    const code = rs[1].toUpperCase();
    if (code.startsWith('NOC-')) return { label: 'Nessun copyright (con limiti noti)', open: false };
    if (code === 'INC' || code.startsWith('INC-')) return { label: 'Protetto da copyright', open: false };
    return { label: 'Diritti non chiari', open: false };
  }

  // Sigle testuali (es. LicenseShortName di Wikimedia, "license" di OpenVerse)
  const t = s.toUpperCase().replace(/[_\s]+/g, ' ');
  if (/^CC0\b|PUBLIC DOMAIN DEDICATION/.test(t)) return { label: 'CC0', open: true };
  if (/^PUBLIC DOMAIN|^PDM\b|^PD\b|PUBLIC DOMAIN MARK/.test(t)) return { label: 'Pubblico dominio', open: true };
  const sigla = t.match(/^CC[ -]BY(?:[ -](SA|NC|ND|NC-SA|NC-ND|NC SA|NC ND))?(?:[ -]([0-9]\.[0-9]))?\b/);
  if (sigla) {
    const mod = (sigla[1] ?? '').replace(' ', '-');
    return { label: `CC BY${mod ? `-${mod}` : ''}${sigla[2] ? ` ${sigla[2]}` : ''}`, open: mod === '' || mod === 'SA' };
  }
  return null;
}

/** "Fornitore via Aggregatore" (es. "Rijksmuseum via Europeana"); senza fornitore resta il solo aggregatore. */
export function viaAttribution(provider: unknown, aggregator: string): string {
  // DPLA restituisce dataProvider come oggetto { name, @id }; Europeana come array di stringhe
  const name = provider && typeof provider === 'object' && !Array.isArray(provider) ? (provider as { name?: unknown }).name : provider;
  const p = plainText(name, 80);
  return p ? `${p} via ${aggregator}` : aggregator;
}
