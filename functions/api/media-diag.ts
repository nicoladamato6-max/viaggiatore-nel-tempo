// TEMPORANEO (solo staging): diagnostica delle sorgenti media dal server Cloudflare. DA RIMUOVERE prima della promozione.
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function onRequest({ env }: { env: any }) {
  if (env.ENVIRONMENT !== 'staging') return new Response('Not found', { status: 404 });
  const q = 'Colosseo';
  const targets: Array<[string, string, Record<string, string>?]> = [
    ['wikimedia', `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${q}&gsrlimit=3&prop=imageinfo&iiprop=url|mime&format=json&origin=*`, { 'User-Agent': 'ViaggiatoreNelTempo/1.0 (https://viaggiatore-nel-tempo.pages.dev)' }],
    ['wikimedia-senza-UA', `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${q}&gsrlimit=3&prop=imageinfo&iiprop=url|mime&format=json&origin=*`],
    ['met-v1.1', `https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=${q}&hasImages=true&limit=3`],
    ['openverse', `https://api.openverse.org/v1/images/?q=${q}&page_size=2&license_type=commercial,modification`, { 'User-Agent': 'ViaggiatoreNelTempo/1.0' }],
    ['archive', `https://archive.org/advancedsearch.php?q=${encodeURIComponent('(Colosseo) AND mediatype:(movies OR audio) AND licenseurl:*creativecommons.org*')}&fl[]=identifier,licenseurl&rows=3&output=json`],
    ['dpla', `https://api.dp.la/v2/items?q=${q}&api_key=${env.DPLA_API_KEY ?? ''}&page_size=3&fields=id,object,dataProvider,rights`],
    ['smithsonian', `https://api.si.edu/openaccess/api/v1.0/search?q=${q}&api_key=${env.SMITHSONIAN_API_KEY ?? ''}&rows=2&online_media_type=Images`],
  ];
  const out: unknown[] = [];
  for (const [name, url, headers] of targets) {
    const t = Date.now();
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      const txt = await r.text();
      out.push({ name, status: r.status, ms: Date.now() - t, body: txt.slice(0, name === 'dpla' || name === 'smithsonian' ? 700 : 160).replace(/api_key=[^&"]+/g, 'api_key=***') });
    } catch (e) { out.push({ name, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t }); }
  }
  return new Response(JSON.stringify(out, null, 1), { headers: { 'Content-Type': 'application/json' } });
}
