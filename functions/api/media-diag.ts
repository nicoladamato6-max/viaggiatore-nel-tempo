// TEMPORANEO (solo staging): diagnostica delle sorgenti media dal server Cloudflare. DA RIMUOVERE prima della promozione.
/* eslint-disable @typescript-eslint/no-explicit-any */
export async function onRequest({ env }: { env: any }) {
  if (env.ENVIRONMENT !== 'staging') return new Response('Not found', { status: 404 });
  const q = 'Colosseo';
  const out: any = {};
  const timed = async (f: () => Promise<any>) => { const t = Date.now(); try { return { ...(await f()), ms: Date.now() - t }; } catch (e) { return { error: e instanceof Error ? e.message : String(e), ms: Date.now() - t }; } };

  out.dpla = await timed(async () => {
    const r = await fetch(`https://api.dp.la/v2/items?${new URLSearchParams({ q, api_key: env.DPLA_API_KEY ?? '', page_size: '15', fields: 'id,sourceResource,object,dataProvider,rights' })}`, { signal: AbortSignal.timeout(8000) });
    const j: any = await r.json();
    return { status: r.status, n: j.docs?.length, rights: (j.docs ?? []).map((d: any) => d.rights).slice(0, 15), dataProviderType: typeof j.docs?.[0]?.dataProvider, hasObject: (j.docs ?? []).filter((d: any) => d.object).length };
  });
  out.smithsonian = await timed(async () => {
    const r = await fetch(`https://api.si.edu/openaccess/api/v1.0/search?${new URLSearchParams({ q, api_key: env.SMITHSONIAN_API_KEY ?? '', rows: '5', online_media_type: 'Images' })}`, { signal: AbortSignal.timeout(8000) });
    const j: any = await r.json();
    const rows = j.response?.rows ?? [];
    return { status: r.status, n: rows.length, sample: rows.slice(0, 4).map((x: any) => { const d = x.content?.descriptiveNonRepeating; const m = d?.online_media?.media?.[0]; return { hasThumb: !!m?.thumbnail, mediaKeys: m ? Object.keys(m) : null, usage: m?.usage, data_source: d?.data_source, record_link: !!d?.record_link }; }) };
  });
  out.openverse = await timed(async () => {
    const r = await fetch(`https://api.openverse.org/v1/images/?${new URLSearchParams({ q, page_size: '5', license_type: 'commercial,modification' })}`, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'ViaggiatoreNelTempo/1.0' } });
    const t = await r.text(); let j: any = {}; try { j = JSON.parse(t); } catch { /* */ }
    return { status: r.status, hasKeyVar: !!env.OPENVERSE_API_KEY, n: j.results?.length, firstKeys: j.results?.[0] ? Object.keys(j.results[0]).slice(0, 12) : t.slice(0, 200), url0: !!j.results?.[0]?.url };
  });
  return new Response(JSON.stringify(out, null, 1), { headers: { 'Content-Type': 'application/json' } });
}
