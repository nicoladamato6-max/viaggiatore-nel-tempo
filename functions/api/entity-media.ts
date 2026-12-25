// GET /api/entity-media?title=...&year=...&locale=it
// Aggrega media da 9 sorgenti open/gratuite.
// Sorgenti senza chiave: Archive, Met Museum, Wikimedia Commons
// Sorgenti con chiave gratuita: YouTube, Europeana, DPLA, Smithsonian, OpenVerse
/* eslint-disable @typescript-eslint/no-explicit-any */
import { checkRateLimit } from './_shared';
import { baseTtl, cacheRequestFor, ttlFor } from './_mediaCache';
import { licenseInfo, plainText, viaAttribution } from './_mediaLicense';

interface MediaEnv {
  YOUTUBE_API_KEY?:     string;
  EUROPEANA_API_KEY?:   string;
  DPLA_API_KEY?:        string;
  SMITHSONIAN_API_KEY?: string;
  OPENVERSE_API_KEY?:   string;
  VIAGGIATORE_KV?:      any;
  RATE_LIMITER?:        import("./_shared").RateLimiterNamespace;
  RL_ENTITY_MEDIA?:     string;  // Rate limit soglia (default: 30 req/min)
  MEDIA_CACHE_TTL?:     string;  // Durata cache in secondi (default 86400 = 24 h; 0 = cache spenta)
}

interface MediaItem {
  type:         'video' | 'image' | 'audio';
  title:        string;
  url:          string;
  thumbnail?:   string;
  source:       'youtube' | 'archive' | 'europeana' | 'met' | 'wikimedia' | 'dpla' | 'smithsonian' | 'openverse';
  year?:        string;
  description?: string;
  attribution?: string;   // A7: chi ha fornito/creato il contenuto (es. "Rijksmuseum via Europeana")
  license?:     string;   // A8: etichetta breve della licenza (es. "CC BY 4.0", "CC0", "Pubblico dominio")
}

interface PagesContext {
  request: Request;
  env: MediaEnv;
  waitUntil?: (p: Promise<unknown>) => void;
}

function cors(status = 200) {
  return new Response(null, {
    status,
    headers: {
      'Access-Control-Allow-Origin':  '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

/** Risposta al client: X-Cache indica se arriva dalla cache; il browser puo' tenerla 5 minuti (la copia in cache dura di piu'). */
function withCacheHeaders(res: Response, state: 'HIT' | 'MISS' | 'BYPASS'): Response {
  const out = new Response(res.body, res);
  out.headers.set('X-Cache', state);
  out.headers.set('Cache-Control', 'public, max-age=300');
  return out;
}

function interleave(...arrays: MediaItem[][]): MediaItem[] {
  const result: MediaItem[] = [];
  const max = Math.max(...arrays.map(a => a.length), 0);
  for (let i = 0; i < max; i++) {
    for (const arr of arrays) {
      if (arr[i]) result.push(arr[i]);
    }
  }
  return result;
}

// ── Internet Archive (nessuna chiave) ────────────────────────────────────────
async function fetchArchive(query: string, locale: string): Promise<MediaItem[]> {
  try {
    const lang = locale === 'it' ? 'ita' : 'eng';
    // A8: solo materiale con licenza Creative Commons dichiarata (campo licenseurl); poi si tengono solo le licenze che
    // ammettono il riuso commerciale (CC BY, CC BY-SA, CC0, pubblico dominio), escludendo NC/ND.
    const q = encodeURIComponent(`(${query}) AND mediatype:(movies OR audio) AND language:(${lang} OR und) AND licenseurl:*creativecommons.org*`);
    const url = `https://archive.org/advancedsearch.php?q=${q}&fl[]=identifier,title,mediatype,year,licenseurl,creator&rows=12&output=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const data = await res.json() as { response?: { docs?: { identifier: string; title?: string; mediatype?: string; year?: string; licenseurl?: string | string[]; creator?: string | string[] }[] } };
    const out: MediaItem[] = [];
    for (const d of data.response?.docs ?? []) {
      const lic = licenseInfo(d.licenseurl);
      if (!d.identifier || !lic?.open) continue;
      out.push({
        type:        d.mediatype === 'audio' ? 'audio' : 'video',
        title:       d.title ?? d.identifier,
        url:         `https://archive.org/details/${d.identifier}`,
        thumbnail:   `https://archive.org/services/img/${d.identifier}`,
        source:      'archive',
        year:        d.year,
        attribution: plainText(d.creator, 80) ?? 'Internet Archive',
        license:     lic.label,
      });
    }
    return out.slice(0, 5);
  } catch { return []; }
}

// ── Met Museum (nessuna chiave) ───────────────────────────────────────────────
async function fetchMet(query: string): Promise<MediaItem[]> {
  try {
    const searchRes = await fetch(
      `https://collectionapi.metmuseum.org/public/collection/v1.1/search?q=${encodeURIComponent(query)}&hasImages=true&limit=8`,   // v1 dismesso dal Met il 01/10/2026 (410)
      { signal: AbortSignal.timeout(5000) }
    );
    if (!searchRes.ok) return [];
    const { objectIDs } = await searchRes.json() as { objectIDs?: number[] };
    if (!objectIDs?.length) return [];

    const objects = await Promise.all(
      objectIDs.slice(0, 5).map(id =>
        fetch(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`, {
          signal: AbortSignal.timeout(3000),
        }).then(r => r.ok ? r.json() : null).catch(() => null)
      )
    );

    return (objects as (Record<string, unknown> | null)[])
      .filter(o => o?.primaryImageSmall && o.isPublicDomain !== false)   // A8: immagini solo per oggetti Open Access (CC0)
      .map(o => ({
        type:        'image',
        title:       (o!.title as string) ?? query,
        url:         (o!.objectURL as string) ?? `https://www.metmuseum.org/art/collection/search/${o!.objectID}`,
        thumbnail:   o!.primaryImageSmall as string,
        source:      'met',
        year:        o!.objectDate ? String(o!.objectDate).replace(/\D.*/, '') : undefined,
        description: (o!.artistDisplayName as string) || undefined,
        attribution: 'The Metropolitan Museum of Art',
        license:     'CC0',
      } satisfies MediaItem));
  } catch { return []; }
}

// ── Wikimedia Commons (nessuna chiave) ───────────────────────────────────────
async function fetchWikimedia(query: string): Promise<MediaItem[]> {
  try {
    const params = new URLSearchParams({
      action:       'query',
      generator:    'search',
      gsrnamespace: '6',
      gsrsearch:    query,
      gsrlimit:     '6',
      prop:         'imageinfo',
      iiprop:       'url|mime|extmetadata',
      iiextmetadatafilter: 'LicenseShortName|Artist|Credit',
      iiurlwidth:   '400',
      format:       'json',
      origin:       '*',
    });
    const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'ViaggiatoreNelTempo/1.0 (https://viaggiatore-nel-tempo.pages.dev)' },   // richiesto dalla policy Wikimedia
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      query?: { pages?: Record<string, { title?: string; imageinfo?: [{ url?: string; descriptionurl?: string; thumburl?: string; mime?: string; extmetadata?: Record<string, { value?: string }> }] }> }
    };
    return Object.values(data.query?.pages ?? {})
      .filter(p => p.imageinfo?.[0]?.url && p.imageinfo[0].mime?.startsWith('image/'))
      .map(p => {
        const ii = p.imageinfo![0];
        const lic = licenseInfo(ii.extmetadata?.LicenseShortName?.value);
        return {
          type:        'image',
          title:       (p.title ?? '').replace(/^File:/, '').replace(/_/g, ' ').replace(/\.[^.]+$/, ''),
          url:         ii.descriptionurl ?? ii.url!,   // pagina del file su Commons: li' stanno autore e licenza completi
          thumbnail:   ii.thumburl ?? ii.url,
          source:      'wikimedia',
          attribution: plainText(ii.extmetadata?.Artist?.value, 80) ?? plainText(ii.extmetadata?.Credit?.value, 80) ?? 'Wikimedia Commons',
          license:     lic?.label ?? plainText(ii.extmetadata?.LicenseShortName?.value, 30),
        } satisfies MediaItem;
      });
  } catch { return []; }
}

// ── YouTube Data API v3 ───────────────────────────────────────────────────────
async function fetchYouTube(query: string, locale: string, key: string): Promise<MediaItem[]> {
  try {
    const suffix = locale === 'it' ? ' storia documentario' : ' history documentary';
    const params = new URLSearchParams({
      part:              'snippet',
      q:                 query + suffix,
      type:              'video',
      maxResults:        '5',
      key,
      relevanceLanguage: locale,
      videoEmbeddable:   'true',
    });
    const res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      items?: { id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string; thumbnails?: { medium?: { url?: string } }; publishedAt?: string } }[]
    };
    return (data.items ?? [])
      .filter(it => it.id?.videoId)
      .map(it => ({
        type:      'video',
        title:     plainText(it.snippet?.title, 150) ?? 'Video',   // l'API YouTube restituisce entita' HTML (&#39;)
        url:       `https://www.youtube.com/watch?v=${it.id!.videoId}`,
        thumbnail: it.snippet?.thumbnails?.medium?.url,
        source:    'youtube',
        year:      it.snippet?.publishedAt?.slice(0, 4),
        attribution: plainText(it.snippet?.channelTitle, 60) ? `Canale ${plainText(it.snippet?.channelTitle, 60)}` : 'YouTube',
      } satisfies MediaItem));
  } catch { return []; }
}

// ── Europeana ─────────────────────────────────────────────────────────────────
async function fetchEuropeana(query: string, key: string): Promise<MediaItem[]> {
  try {
    const params = new URLSearchParams({
      query,
      rows:      '5',
      wskey:     key,
      media:     'true',
      thumbnail: 'true',
      type:      'IMAGE',
      profile:   'minimal',
      reusability: 'open',   // A8: solo contenuti riutilizzabili (CC0, pubblico dominio, CC BY, CC BY-SA)
    });
    const res = await fetch(`https://api.europeana.eu/record/v2/search.json?${params}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      items?: { id?: string; title?: string[]; edmPreview?: string[]; year?: string[]; guid?: string; dataProvider?: string[]; rights?: string[] }[]
    };
    return (data.items ?? [])
      .filter(it => it.edmPreview?.[0])
      .map(it => ({
        type:        'image',
        title:       it.title?.[0] ?? query,
        url:         it.guid ?? `https://www.europeana.eu/item${it.id}`,
        thumbnail:   it.edmPreview![0],
        source:      'europeana',
        year:        it.year?.[0],
        attribution: viaAttribution(it.dataProvider, 'Europeana'),   // A7: istituzione di origine, non solo "Europeana"
        license:     licenseInfo(it.rights)?.label,
      } satisfies MediaItem));
  } catch { return []; }
}

// ── DPLA — Digital Public Library of America (chiave gratuita) ───────────────
async function fetchDPLA(query: string, key: string): Promise<MediaItem[]> {
  try {
    const params = new URLSearchParams({
      q:         query,
      api_key:   key,
      page_size: '15',      // si filtra per licenza aperta: serve margine
      fields:    'id,sourceResource,object,dataProvider,rights',
    });
    const res = await fetch(`https://api.dp.la/v2/items?${params}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      docs?: { id?: string; object?: string; dataProvider?: string | string[]; rights?: string | string[]; sourceResource?: { title?: string[]; date?: { displayDate?: string }; description?: string[] } }[]
    };
    // A8: DPLA mescola contenuti con diritti diversi; si tengono solo quelli con licenza aperta dichiarata (campo rights).
    const out: MediaItem[] = [];
    for (const d of data.docs ?? []) {
      const lic = licenseInfo(d.rights);
      if (!d.object || !lic?.open) continue;
      out.push({
        type:        'image',
        title:       d.sourceResource?.title?.[0] ?? query,
        url:         `https://dp.la/item/${d.id}`,
        thumbnail:   d.object,
        source:      'dpla',
        year:        d.sourceResource?.date?.displayDate?.slice(0, 4),
        description: d.sourceResource?.description?.[0],
        attribution: viaAttribution(d.dataProvider, 'DPLA'),
        license:     lic.label,
      });
    }
    return out.slice(0, 5);
  } catch { return []; }
}

// ── Smithsonian Open Access (chiave gratuita) ─────────────────────────────────
async function fetchSmithsonian(query: string, key: string): Promise<MediaItem[]> {
  try {
    const params = new URLSearchParams({
      q:                 query,
      api_key:           key,
      rows:              '5',
      online_media_type: 'Images',
    });
    const res = await fetch(`https://api.si.edu/openaccess/api/v1.0/search?${params}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      response?: { rows?: { id?: string; title?: string; content?: { descriptiveNonRepeating?: { online_media?: { media?: { thumbnail?: string; usage?: { access?: string } }[] }; record_link?: string; data_source?: string } } }[] }
    };
    // A8: Open Access = CC0, ma alcuni file riportano "Usage conditions apply": si scartano quelli con condizioni esplicite.
    return (data.response?.rows ?? [])
      .filter(r => {
        const m = r.content?.descriptiveNonRepeating?.online_media?.media?.[0];
        return m?.thumbnail && (!m.usage?.access || /^cc0$/i.test(m.usage.access));
      })
      .map(r => ({
        type:        'image',
        title:       r.title ?? query,
        url:         r.content?.descriptiveNonRepeating?.record_link ?? `https://collections.si.edu/search/results.htm?q=${encodeURIComponent(query)}`,
        thumbnail:   r.content!.descriptiveNonRepeating!.online_media!.media![0].thumbnail,
        source:      'smithsonian',
        attribution: plainText(r.content?.descriptiveNonRepeating?.data_source, 80) ?? 'Smithsonian Institution',
        license:     'CC0',
      } satisfies MediaItem));
  } catch { return []; }
}

// ── OpenVerse — Creative Commons (chiave gratuita, anonimo rate-limited) ──────
async function fetchOpenVerse(query: string, key?: string): Promise<MediaItem[]> {
  try {
    const params = new URLSearchParams({
      q:            query,
      page_size:    '5',
      license_type: 'commercial,modification',
    });
    const headers: Record<string, string> = { 'User-Agent': 'ViaggiatoreNelTempo/1.0' };
    if (key) headers['Authorization'] = `Bearer ${key}`;
    const res = await fetch(`https://api.openverse.org/v1/images/?${params}`, {
      signal: AbortSignal.timeout(5000),
      headers,
    });
    if (!res.ok) return [];
    const data = await res.json() as {
      results?: { id?: string; title?: string; url?: string; thumbnail?: string; creator?: string; foreign_landing_url?: string; license?: string; license_version?: string; license_url?: string; provider?: string; source?: string }[]
    };
    return (data.results ?? [])
      .filter(r => r.url)
      .map(r => {
        const lic = licenseInfo(r.license_url) ?? licenseInfo(`CC ${r.license ?? ''} ${r.license_version ?? ''}`.trim());
        const origin = plainText(r.source ?? r.provider, 40);
        const creator = plainText(r.creator, 60);
        return {
          type:        'image',
          title:       r.title ?? query,
          url:         r.foreign_landing_url ?? r.url!,   // pagina d'origine (con autore e licenza), non il file grezzo
          thumbnail:   r.thumbnail ?? r.url,
          source:      'openverse',
          description: r.creator,
          attribution: creator ? (origin ? `${creator} via ${origin}` : creator) : (origin ?? 'OpenVerse'),
          license:     lic?.label,
        } satisfies MediaItem;
      });
  } catch { return []; }
}

// ── Handler principale ────────────────────────────────────────────────────────
export async function onRequest({ request, env, waitUntil }: PagesContext) {
  if (request.method === 'OPTIONS') return cors();
  if (request.method !== 'GET') return jsonRes({ error: 'Method not allowed' }, 405);

  const rl = await checkRateLimit(request, 'entity-media', env, parseInt(env.RL_ENTITY_MEDIA ?? '30'), 60);
  if (rl) return rl;

  const { searchParams } = new URL(request.url);
  const title  = (searchParams.get('title')  ?? '').trim();
  const locale = (searchParams.get('locale') ?? 'it').trim();

  if (!title) return jsonRes({ error: 'title required' }, 400);

  // A1: cache delle risposte (Cache API di Cloudflare). Fail-open: qualsiasi errore della cache = si interrogano le sorgenti.
  const base = baseTtl(env.MEDIA_CACHE_TTL);
  const cache: Cache | undefined = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = cache && base > 0 && searchParams.get('debug') !== '1' ? cacheRequestFor(locale, title) : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return withCacheHeaders(hit, 'HIT');
    } catch (e) { console.error(`[media-cache] lettura fallita: ${e instanceof Error ? e.message : String(e)}`); }
  }

  const [archive, met, wikimedia, youtube, europeana, dpla, smithsonian, openverse] = await Promise.all([
    fetchArchive(title, locale),
    fetchMet(title),
    fetchWikimedia(title),
    env.YOUTUBE_API_KEY     ? fetchYouTube(title, locale, env.YOUTUBE_API_KEY)         : Promise.resolve<MediaItem[]>([]),
    env.EUROPEANA_API_KEY   ? fetchEuropeana(title, env.EUROPEANA_API_KEY)             : Promise.resolve<MediaItem[]>([]),
    env.DPLA_API_KEY        ? fetchDPLA(title, env.DPLA_API_KEY)                       : Promise.resolve<MediaItem[]>([]),
    env.SMITHSONIAN_API_KEY ? fetchSmithsonian(title, env.SMITHSONIAN_API_KEY)         : Promise.resolve<MediaItem[]>([]),
    fetchOpenVerse(title, env.OPENVERSE_API_KEY),
  ]);

  if ((env as any).ENVIRONMENT === 'staging' && searchParams.get('debug') === '1') {   // TEMPORANEO: conteggio per sorgente
    return jsonRes({ sources: { youtube: youtube.length, met: met.length, wikimedia: wikimedia.length, archive: archive.length, europeana: europeana.length, dpla: dpla.length, smithsonian: smithsonian.length, openverse: openverse.length } });
  }
  const items = interleave(youtube, met, wikimedia, archive, europeana, dpla, smithsonian, openverse).slice(0, 12);
  const ttl = ttlFor(base, items.length, !!env.YOUTUBE_API_KEY, youtube.length);
  const body = JSON.stringify({ items });
  if (cache && cacheKey && ttl > 0) {
    const stored = new Response(body, { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': `public, max-age=${ttl}` } });
    const put = cache.put(cacheKey, stored).catch(e => console.error(`[media-cache] scrittura fallita: ${e instanceof Error ? e.message : String(e)}`));
    if (waitUntil) waitUntil(put); else await put;
  }
  return withCacheHeaders(new Response(body, { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }), cacheKey && ttl > 0 ? 'MISS' : 'BYPASS');
}
