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
//
// Playback fix (2026-12-27): segments returned 200 but the player
// never advanced. Each upstream segment takes 1.2-1.5s TTFB
// (catflix audio-selected generation; loa up to 14s) and hls.js
// loads fragments sequentially, so download time per segment was
// >= its EXTINF duration and the buffer never grew. The relay now
// pipelines: serving a media playlist prefetches its first
// segments, serving segment N prefetches N+1/N+2, and segments +
// playlists are cached in memory with in-flight dedupe, so the
// player mostly hits cache and retries never regenerate upstream.
const ALLOW_HOST = /(^|\.)(alessiorizzo0127\.workers\.dev|itsnitrox\.tech|finepulfe\.xyz|fastcloudora\.online|shedv455ess\.com|hscow\.com|fcxmb\.com|ibyteimg\.com|tiktokcdn\.com|hakunaymatata\.com|googleusercontent\.com|storage\.googleapis\.com|cloudflarestorage\.com|pixeldrain\.dev)$/i;
// 4KHDHub resolved file hosts are per-file workers.dev subdomains;
// only allow them for direct media files, never as a general proxy.
const ALLOW_MEDIA_HOST=/\.workers\.dev$/i;
// HubCloud-family landing pages: resolve here and proxy the file from
// the same egress. Resolved direct URLs are IP-bound to whoever
// resolved them (googleusercontent 404 from any other IP, workers.dev
// mirrors 403/502 per-ASN and rotate per resolve), so resolve+play
// must share one egress; the edge resolver + edge play split is what
// broke 4KHDHub/HDHub4U exact taps.
const LANDING_HOST=/^(?:[^.]+\.)?(?:hubcloud\.[a-z]+|hubdrive\.[a-z]+|hubcdn\.[a-z]+|greenmotors\.[a-z]+|gamerxyt\.com)$/i;
const landingCache=new Map(); // landing -> {url,exp}
function rot13(x){return x.replace(/[a-zA-Z]/g,c=>{const b=c<='Z'?65:97;return String.fromCharCode(b+(c.charCodeAt(0)-b+13)%26);});}
function b64d(x){return atob(x.replace(/-/g,'+').replace(/_/g,'/'));}
function decodeGreen(token){try{const j=JSON.parse(b64d(rot13(b64d(b64d(token)))));return j.o?b64d(j.o):null;}catch(_){return null;}}
async function fetchHtml(u,ref){try{const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36','Referer':ref||'https://4khdhub.lol/'},redirect:'follow',signal:AbortSignal.timeout(10000)});return r.ok?await r.text():null;}catch(_){return null;}}
function directFromHtml(html){
  if(!html)return null;
  const pats=[/href=["'](https:\/\/[^"']*\.cloudflarestorage\.com[^"']+)["']/i,
    /href=["'](https:\/\/storage\.googleapis\.com\/[^"']+)["']/i,
    /href=["'](https:\/\/video-downloads\.googleusercontent\.com\/[^"']+)["']/i,
    /href=["'](https:\/\/gpdl\.hubcloud\.[^/]+\/[^"']+)["']/i,
    /href=["'](https:\/\/fuckingfast\.[^/]+\/[^"']+)["']/i,
    /href=["'](https:\/\/[^"']*\.workers\.dev\/[^"']+)["']/i,
    /href=["'](https:\/\/[^"']+\.(?:mkv|mp4)(?:\?[^"']*)?)["']/i];
  for(const re of pats){const m=html.match(re);if(m)return m[1].replace(/&amp;/g,'&');}
  const px=html.match(/href=["']https:\/\/pixeldrain\.[^/]+\/u\/([A-Za-z0-9_-]+)["']/i);
  if(px&&px[1]!=='negn6f')return 'https://pixeldrain.dev/api/file/'+px[1];
  return null;
}
async function resolveLanding(landing,ref,depth){
  depth=depth||0; if(depth>3||!landing)return null;
  let u=landing;
  if(/greenmotors/i.test(u)){
    const html=await fetchHtml(u,ref||'https://4khdhub.lol/');
    const t=html&&html.match(/s\(\s*['"]o['"]\s*,\s*['"]([^'"]+)['"]/);
    const dec=t&&decodeGreen(t[1]);
    if(!dec)return null; u=dec;
    if(!LANDING_HOST.test(new URL(u).hostname))return u;
  }
  if(/hubcdn/i.test(u)){
    const html=await fetchHtml(u,ref);
    const r=html&&html.match(/[?&]r=([A-Za-z0-9+/=_-]+)/);
    if(r){try{const dec=b64d(r[1]);const lm=dec.match(/[?&]link=([^&"'\s]+)/);
      if(lm)return decodeURIComponent(lm[1]);}catch(_){}}
    return directFromHtml(html);
  }
  if(!LANDING_HOST.test(new URL(u).hostname))return u;
  let html=await fetchHtml(u,/hubdrive/i.test(u)?'https://4khdhub.lol/':'https://greenmotors.cc/');
  if(!html)return null;
  const direct=directFromHtml(html); if(direct)return direct;
  const gamer=html.match(/href=["'](https:\/\/gamerxyt\.com\/hubcloud\.php\?[^"']+)["']/i);
  if(gamer){
    const gh=await fetchHtml(gamer[1].replace(/&amp;/g,'&'),u);
    const gd=directFromHtml(gh); if(gd)return gd;
  }
  const onward=html.match(/href=["'](https:\/\/(?:[^"']*\.)?hubcloud\.[a-z]+\/drive\/(?!admin["'/])[^"']+)["']/i);
  if(onward)return resolveLanding(onward[1].replace(/&amp;/g,'&'),u,depth+1);
  return null;
}
async function resolveLandingCached(landing,ref,force){
  const hit=landingCache.get(landing);
  if(!force&&hit&&hit.exp>Date.now())return hit.url;
  // HubCloud mirrors rotate per resolve and 403 intermittently;
  // one attempt failing does not mean the row is dead.
  let url=null;
  for(let i=0;i<3&&!url;i++){
    url=await resolveLanding(landing,ref);
    if(!url&&i<2)await new Promise(r=>setTimeout(r,800*(i+1)));
  }
  if(url){landingCache.set(landing,{url,exp:Date.now()+1200000});
    if(landingCache.size>200)landingCache.delete(landingCache.keys().next().value);}
  return url;
}
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
  'Access-Control-Allow-Headers': 'Range,Content-Type',
  'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Content-Type,Accept-Ranges',
};

const PLAYLIST_TTL = 600000;
const SEG_TTL = 900000;
const SEG_CACHE_BYTES = 96 * 1024 * 1024;
const SEG_MAX_BYTES = 8 * 1024 * 1024;
const playlistCache = new Map(); // target -> {text, exp}
const segCache = new Map(); // target -> {buf, ct, exp}
let segCacheBytes = 0;
const inflight = new Map(); // target -> Promise<{buf, ct, status}>
const nextMap = new Map(); // segment target -> [next targets]
let prefetchActive = 0;
const prefetchQueue = [];

function upstreamHeaders(host, ref, range) {
  const h = { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' };
  // finepulfe rejects the nxsha Referer; every other allowed host
  // either requires it or ignores it.
  if (!/finepulfe\.xyz$/i.test(host) && ref) {
    h['Referer'] = ref;
    try { h['Origin'] = new URL(ref).origin; } catch (_) {}
  }
  if (range) h['Range'] = range;
  return h;
}

function cacheSegment(target, buf, ct) {
  if (buf.byteLength > SEG_MAX_BYTES) return;
  const old = segCache.get(target);
  if (old) segCacheBytes -= old.buf.byteLength;
  segCache.set(target, { buf, ct, exp: Date.now() + SEG_TTL });
  segCacheBytes += buf.byteLength;
  while (segCacheBytes > SEG_CACHE_BYTES && segCache.size > 1) {
    const k = segCache.keys().next().value;
    segCacheBytes -= segCache.get(k).buf.byteLength;
    segCache.delete(k);
  }
}

function fetchSegment(target, ref) {
  const hit = segCache.get(target);
  if (hit && hit.exp > Date.now()) {
    segCache.delete(target); segCache.set(target, hit); // LRU touch
    return Promise.resolve({ buf: hit.buf, ct: hit.ct, status: 200, cached: true });
  }
  if (inflight.has(target)) return inflight.get(target);
  const p = (async () => {
    const host = new URL(target).hostname;
    const up = await fetch(target, {
      headers: upstreamHeaders(host, ref),
      redirect: 'follow',
      signal: AbortSignal.timeout(60000),
    });
    const buf = await up.arrayBuffer();
    const ct = up.headers.get('content-type') || 'video/mp2t';
    if (up.ok) cacheSegment(target, buf, ct);
    return { buf, ct, status: up.status };
  })();
  inflight.set(target, p);
  p.catch(() => {}).finally(() => inflight.delete(target));
  return p;
}

function prefetch(targets, ref) {
  for (const t of targets) {
    if (!t || segCache.has(t) || inflight.has(t)) continue;
    if (prefetchQueue.length > 24) return;
    prefetchQueue.push([t, ref]);
  }
  while (prefetchActive < 3 && prefetchQueue.length) {
    const [t, r] = prefetchQueue.shift();
    prefetchActive++;
    fetchSegment(t, r).catch(() => {}).finally(() => {
      prefetchActive--;
      prefetch([], r);
    });
  }
}

async function gzipResponse(text, headers) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    headers.set('Content-Encoding', 'gzip');
    headers.set('Vary', 'Accept-Encoding');
    return new Response(buf, { status: 200, headers });
  } catch (_) { return null; }
}

export async function handleRelay(request) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (url.pathname === '/health') return Response.json({ ok: true, relay: 'spytube-external', v: 2 }, { headers: CORS });
  let target = url.searchParams.get('url');
  const refGiven = url.searchParams.has('ref');
  let ref = url.searchParams.get('ref') || 'https://nxsha.space/';
  if (!target || !/^https?:\/\//.test(target)) {
    return Response.json({ error: 'bad url' }, { status: 400, headers: CORS });
  }
  let host;
  try { host = new URL(target).hostname; } catch (_) {
    return Response.json({ error: 'bad url' }, { status: 400, headers: CORS });
  }
  // Landing row: resolve + proxy from this egress (see LANDING_HOST).
  let landing = '';
  if (LANDING_HOST.test(host)) {
    landing = target;
    const direct = await resolveLandingCached(landing, refGiven ? ref : '');
    if (!direct) return Response.json({ error: 'landing resolve failed' }, { status: 502, headers: CORS });
    target = direct;
    host = new URL(target).hostname;
    if (!refGiven) ref = 'https://gamerxyt.com/';
  }
  // Default Referer per file host; an explicit ref always wins.
  // MovieBox CDN wants moviebox.ph, resolved 4K mirrors want gamerxyt;
  // stripping both (old behaviour) made the relay retry fail too.
  if (!refGiven && !landing) {
    if (/hakunaymatata\.com$/i.test(host)) ref = 'https://moviebox.ph/';
    else if (/\.workers\.dev$/i.test(host) && !/alessiorizzo0127/.test(host)) ref = 'https://gamerxyt.com/';
  }
  if (!ALLOW_HOST.test(host) && !(ALLOW_MEDIA_HOST.test(host) && /\.(mkv|mp4|m4v|webm)(\?|$)/i.test(target))) {
    return Response.json({ error: 'host not allowed' }, { status: 403, headers: CORS });
  }
  const range = request.headers.get('Range');
  const isPlaylist = /\.m3u8(\?|$)|master\.txt(\?|$)|index-[^/]*\.txt(\?|$)/i.test(target);
  const px = (u, base) => `${url.origin}/proxy?url=${encodeURIComponent(new URL(u, base).href)}&ref=${encodeURIComponent(ref)}`;

  // Segment path: cache + prefetch pipeline (see header note).
  if (!landing && !isPlaylist && request.method !== 'HEAD' && !/\.(mkv|mp4|m4v|webm)(\?|$)/i.test(target)) {
    try {
      const next = nextMap.get(target);
      if (next) prefetch(next, ref);
      if (!range) {
        const seg = await fetchSegment(target, ref);
        const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay', 'content-type': seg.ct, 'content-length': String(seg.buf.byteLength), 'accept-ranges': 'bytes' });
        if (seg.cached) out.set('x-spy-seg-cache', 'hit');
        return new Response(seg.buf, { status: seg.status, headers: out });
      }
      const hit = segCache.get(target);
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (hit && hit.exp > Date.now() && m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), hit.buf.byteLength - 1) : hit.buf.byteLength - 1;
        if (start <= end) {
          const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay', 'content-type': hit.ct, 'content-range': `bytes ${start}-${end}/${hit.buf.byteLength}`, 'content-length': String(end - start + 1), 'accept-ranges': 'bytes', 'x-spy-seg-cache': 'hit' });
          return new Response(hit.buf.slice(start, end + 1), { status: 206, headers: out });
        }
      }
    } catch (_) {
      return Response.json({ error: 'upstream fetch failed' }, { status: 502, headers: CORS });
    }
  }

  // Playlist path: memory cache (VOD playlists are static; loa
  // variant/audio playlists are ~850KB and took 5-11s via Render).
  if (isPlaylist && request.method !== 'HEAD') {
    const hit = playlistCache.get(target);
    if (hit && hit.exp > Date.now()) {
      const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay', 'content-type': 'application/vnd.apple.mpegurl', 'x-spy-pl-cache': 'hit' });
      if (/gzip/i.test(request.headers.get('Accept-Encoding') || '')) {
        const gz = await gzipResponse(hit.text, out);
        if (gz) return gz;
      }
      return new Response(hit.text, { status: 200, headers: out });
    }
  }

  const fetchUp = (t) => fetch(t, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: upstreamHeaders(new URL(t).hostname, ref, range),
    redirect: 'follow',
    signal: AbortSignal.timeout(60000),
  });
  let up;
  try {
    up = await fetchUp(target);
    // Mirror rotated/blocked for this egress: re-resolve the landing
    // fresh (new mirror) and retry the exact same file once.
    if (landing && !up.ok) {
      try { up.body && up.body.cancel(); } catch (_) {}
      const fresh = await resolveLandingCached(landing, refGiven ? ref : '', true);
      if (fresh && fresh !== target) { target = fresh; up = await fetchUp(target); }
    }
  } catch (e) {
    return Response.json({ error: 'upstream fetch failed' }, { status: 502, headers: CORS });
  }
  const ct = up.headers.get('content-type') || '';
  const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay' });
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (up.headers.get(k)) out.set(k, up.headers.get(k));
  }
  const playlistLike = isPlaylist || /mpegurl/i.test(ct);
  if (up.ok && request.method !== 'HEAD' && playlistLike) {
    let text = await up.text();
    if (text.includes('#EXTM3U')) {
      const base = new URL(target);
      const segTargets = [];
      text = text.split('\n').map(line => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, u) => `URI="${px(u, base)}"`);
        segTargets.push(new URL(t, base).href);
        return px(t, base);
      }).join('\n');
      // Media playlist (segments, no variants): record order for
      // the prefetch pipeline and warm the first segments now, so
      // seg0/seg1 are cached or in flight when the player asks.
      if (segTargets.length && !text.includes('#EXT-X-STREAM-INF')) {
        for (let i = 0; i < segTargets.length; i++) {
          nextMap.set(segTargets[i], segTargets.slice(i + 1, i + 3));
        }
        if (nextMap.size > 20000) nextMap.clear();
        prefetch(segTargets.slice(0, 2), ref);
      }
      if (playlistCache.size > 24) playlistCache.clear();
      playlistCache.set(target, { text, exp: Date.now() + PLAYLIST_TTL });
      out.set('content-type', 'application/vnd.apple.mpegurl');
      out.delete('content-length');
      out.delete('content-range');
      if (/gzip/i.test(request.headers.get('Accept-Encoding') || '')) {
        const gz = await gzipResponse(text, out);
        if (gz) return gz;
      }
      return new Response(text, { status: up.status, headers: out });
    }
    return new Response(text, { status: up.status, headers: out });
  }
  return new Response(up.body, { status: up.status, headers: out });
}
