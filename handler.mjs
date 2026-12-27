// SPYTube external NxSha relay handler (fetch API: Vercel Edge,
// Deno Deploy, Bun). Node entry is relay.mjs, which adapts this.
//
// Why: catflix/loa HLS require Origin/Referer https://nxsha.space
// and explicitly reject Cloudflare Worker subrequests; itsnitrox
// playlists require the nxsha Referer and reject Cloudflare IPs.
// A browser cannot spoof Origin/Referer and the spytube.in edge is
// Cloudflare, so these rows need a non-Cloudflare relay. Playlists,
// variants, audio renditions and segments all pass through here;
// segment URLs in playlists are rewritten back to this relay, so
// catflix segment.ts?audio=index:N (Hindi audio selection) and
// loa/itsnitrox Hindi audio renditions survive intact.
const ALLOW_HOST = /(^|\.)(alessiorizzo0127\.workers\.dev|itsnitrox\.tech|finepulfe\.xyz|fastcloudora\.online|shedv455ess\.com|hscow\.com|fcxmb\.com|ibyteimg\.com|tiktokcdn\.com)$/i;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
  'Access-Control-Allow-Headers': 'Range,Content-Type',
  'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Content-Type,Accept-Ranges',
};

export async function handleRelay(request) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (url.pathname === '/health') return Response.json({ ok: true, relay: 'spytube-external' }, { headers: CORS });
  const target = url.searchParams.get('url');
  const ref = url.searchParams.get('ref') || 'https://nxsha.space/';
  if (!target || !/^https?:\/\//.test(target)) {
    return Response.json({ error: 'bad url' }, { status: 400, headers: CORS });
  }
  let host;
  try { host = new URL(target).hostname; } catch (_) {
    return Response.json({ error: 'bad url' }, { status: 400, headers: CORS });
  }
  if (!ALLOW_HOST.test(host)) {
    return Response.json({ error: 'host not allowed' }, { status: 403, headers: CORS });
  }
  const h = { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' };
  // finepulfe rejects the nxsha Referer; every other allowed host
  // either requires it or ignores it.
  if (!/finepulfe\.xyz$/i.test(host) && ref) {
    h['Referer'] = ref;
    try { h['Origin'] = new URL(ref).origin; } catch (_) {}
  }
  if (request.headers.get('Range')) h['Range'] = request.headers.get('Range');
  let up;
  try {
    up = await fetch(target, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: h,
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return Response.json({ error: 'upstream fetch failed' }, { status: 502, headers: CORS });
  }
  const ct = up.headers.get('content-type') || '';
  const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay' });
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (up.headers.get(k)) out.set(k, up.headers.get(k));
  }
  const px = (u, base) => `${url.origin}/proxy?url=${encodeURIComponent(new URL(u, base).href)}&ref=${encodeURIComponent(ref)}`;
  const isPlaylist = /mpegurl/i.test(ct) || /\.m3u8(\?|$)|master\.txt(\?|$)|index-[^/]*\.txt(\?|$)/i.test(target);
  if (up.ok && request.method !== 'HEAD' && isPlaylist) {
    let text = await up.text();
    if (text.includes('#EXTM3U')) {
      const base = new URL(target);
      text = text.split('\n').map(line => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, u) => `URI="${px(u, base)}"`);
        return px(t, base);
      }).join('\n');
      out.set('content-type', 'application/vnd.apple.mpegurl');
      out.delete('content-length');
      out.delete('content-range');
      return new Response(text, { status: up.status, headers: out });
    }
    return new Response(text, { status: up.status, headers: out });
  }
  return new Response(up.body, { status: up.status, headers: out });
}
