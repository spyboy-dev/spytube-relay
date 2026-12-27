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
const ALLOW_HOST = /(^|\.)(alessiorizzo0127\.workers\.dev|itsnitrox\.tech|finepulfe\.xyz|fastcloudora\.online|shedv455ess\.com|hscow\.com|fcxmb\.com|ibyteimg\.com|tiktokcdn\.com|hakunaymatata\.com|googleusercontent\.com|storage\.googleapis\.com|cloudflarestorage\.com|pixeldrain\.dev|fuckingfast\.[a-z]+)$/i;
const ALLOW_LANDING_FILE=/^(?:gpdl\.)?hubcloud\.[a-z]+$/i;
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
const landingCache=new Map(); // landing -> {cands,exp}
const landingWin=new Map(); // landing -> {url,exp} mirror that served bytes
function rot13(x){return x.replace(/[a-zA-Z]/g,c=>{const b=c<='Z'?65:97;return String.fromCharCode(b+(c.charCodeAt(0)-b+13)%26);});}
function b64d(x){return atob(x.replace(/-/g,'+').replace(/_/g,'/'));}
function decodeGreen(token){try{const j=JSON.parse(b64d(rot13(b64d(b64d(token)))));return j.o?b64d(j.o):null;}catch(_){return null;}}
async function fetchHtml(u,ref){try{const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36','Referer':ref||'https://4khdhub.lol/'},redirect:'follow',signal:AbortSignal.timeout(12000)});return r.ok?await r.text():null;}catch(_){return null;}}
function candidatesFromHtml(html){
  if(!html)return [];
  const pats=[/href=["'](https:\/\/[^"']*\.cloudflarestorage\.com[^"']+)["']/gi,
    /href=["'](https:\/\/storage\.googleapis\.com\/[^"']+)["']/gi,
    /href=["'](https:\/\/video-downloads\.googleusercontent\.com\/[^"']+)["']/gi,
    /href=["'](https:\/\/[^"']*\.workers\.dev\/[^"']+)["']/gi,
    /href=["'](https:\/\/gpdl\.hubcloud\.[^/]+\/[^"']+)["']/gi,
    /href=["'](https:\/\/fuckingfast\.[^/]+\/[^"']+)["']/gi,
    /href=["'](https:\/\/[^"']+\.(?:mkv|mp4)(?:\?[^"']*)?)["']/gi];
  const out=[]; const seen=new Set();
  const add=u=>{u=String(u||'').replace(/&amp;/g,'&'); if(/^https:\/\//.test(u)&&!seen.has(u)){seen.add(u);out.push(u);}};
  for(const re of pats){let m; while((m=re.exec(html)))add(m[1]);}
  const px=html.match(/href=["']https:\/\/pixeldrain\.[^/]+\/u\/([A-Za-z0-9_-]+)["']/i);
  if(px&&px[1]!=='negn6f')add('https://pixeldrain.dev/api/file/'+px[1]);
  return out;
}
function directFromHtml(html){return candidatesFromHtml(html)[0]||null;}
async function resolveLandingCandidates(landing,ref,depth){
  depth=depth||0; if(depth>3||!landing)return [];
  let u=landing;
  try{
  if(/greenmotors/i.test(u)){
    const html=await fetchHtml(u,ref||'https://4khdhub.lol/');
    const t=html&&html.match(/s\(\s*['"]o['"]\s*,\s*['"]([^'"]+)['"]/);
    const dec=t&&decodeGreen(t[1]);
    if(!dec)return []; u=dec;
    if(!LANDING_HOST.test(new URL(u).hostname))return [u];
  }
  if(/hubcdn/i.test(u)){
    const html=await fetchHtml(u,ref);
    const out=[];
    const r=html&&html.match(/[?&]r=([A-Za-z0-9+/=_-]+)/);
    if(r){try{const dec=b64d(r[1]);const lm=dec.match(/[?&]link=([^&"'\s]+)/);
      if(lm)out.push(decodeURIComponent(lm[1]));}catch(_){}}
    return [...new Set([...out,...candidatesFromHtml(html)])];
  }
  if(!LANDING_HOST.test(new URL(u).hostname))return [u];
  let html=await fetchHtml(u,/hubdrive/i.test(u)?'https://4khdhub.lol/':'https://greenmotors.cc/');
  if(!html&&/hubcloud\.pw/i.test(u)){
    for(const mir of ['hubcloud.ist','hubcloud.club','hubcloud.co','hubcloud.mov']){
      const mu=u.replace(/hubcloud\.pw/i,mir); html=await fetchHtml(mu,'https://greenmotors.cc/');
      if(html){u=mu;break;}
    }
  }
  if(!html)return [];
  // Gamerxyt page carries the real mirror set; hubcloud page links can
  // be stale/quota-dead. Collect candidates from BOTH pages (gamer
  // first) so playback can fall to an alternate mirror of the exact
  // same file instead of dying on the first 403/quota mirror.
  let gamerCands=[];
  const gamer=html.match(/href=["'](https:\/\/gamerxyt\.com\/hubcloud\.php\?[^"']+)["']/i);
  if(gamer){
    const gh=await fetchHtml(gamer[1].replace(/&amp;/g,'&'),u);
    gamerCands=candidatesFromHtml(gh);
  }
  const cands=[...new Set([...gamerCands,...candidatesFromHtml(html)])];
  if(cands.length)return cands;
  const onward=html.match(/href=["'](https:\/\/(?:[^"']*\.)?hubcloud\.[a-z]+\/drive\/(?!admin["'/])[^"']+)["']/i);
  if(onward)return resolveLandingCandidates(onward[1].replace(/&amp;/g,'&'),u,depth+1);
  return [];
  }catch(_){return [];}
}
async function resolveLanding(landing,ref,depth){
  const c=await resolveLandingCandidates(landing,ref,depth);
  return c[0]||null;
}
async function resolveLandingCandidatesCached(landing,ref,force){
  const hit=landingCache.get(landing);
  if(!force&&hit&&hit.exp>Date.now())return hit.cands;
  let cands=[];
  for(let i=0;i<3&&!cands.length;i++){
    cands=await resolveLandingCandidates(landing,ref);
    if(!cands.length&&i<2)await new Promise(r=>setTimeout(r,800*(i+1)));
  }
  if(cands.length){landingCache.set(landing,{cands,exp:Date.now()+300000});
    if(landingCache.size>200)landingCache.delete(landingCache.keys().next().value);}
  return cands;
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
  const h = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'Accept': '*/*' };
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
  if (url.pathname === '/health') return Response.json({ ok: true, relay: 'spytube-external', v: 4 }, { headers: CORS });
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
  let landing = ''; let landingCands = [];
  if (LANDING_HOST.test(host)) {
    landing = target;
    landingCands = await resolveLandingCandidatesCached(landing, refGiven ? ref : '');
    if (!landingCands.length) return Response.json({ error: 'landing resolve failed' }, { status: 502, headers: CORS });
    target = landingCands[0];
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
  if (!landing && !ALLOW_HOST.test(host) && !ALLOW_LANDING_FILE.test(host) && !(ALLOW_MEDIA_HOST.test(host) && /\.(mkv|mp4|m4v|webm)(\?|$)/i.test(target))) {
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

  const fetchUp = async (t, rangeOverride) => {
    // Header timeout only: a whole-body AbortSignal.timeout kills
    // open-ended MSE range streams mid-file (mediabunny bytes=N-).
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      return await fetch(t, {
        method: 'GET',
        headers: upstreamHeaders(new URL(t).hostname, ref, rangeOverride !== undefined ? rangeOverride : range),
        redirect: 'follow',
        signal: ctl.signal,
      });
    } finally { clearTimeout(timer); }
  };
  // A mirror can answer 200/206 with an HTML quota page, a JSON
  // error, or a zip-wrapped MKV (TBOX). Serving that to MSE is the
  // "Reading MKV stream headers..." hang. Sniff the first chunk on
  // header reads (range start 0 / no range) and reject non-media.
  const rangeStart = (() => { const m = /^bytes=(\d+)-/.exec(range || ''); return m ? Number(m[1]) : 0; })();
  const sniffMedia = async (r, cand) => {
    const ct0 = r.headers.get('content-type') || '';
    if (/text\/html|application\/json/i.test(ct0)) throw new Error('html/json mirror ' + new URL(cand).hostname);
    if (!r.body || rangeStart > 0) return r;
    const reader = r.body.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('mirror first-byte timeout ' + new URL(cand).hostname)), 15000)),
    ]).catch(e => { try { reader.cancel(); } catch (_) {} throw e; });
    if (first.done || !first.value || !first.value.byteLength) throw new Error('empty mirror ' + new URL(cand).hostname);
    const b = first.value;
    const head = String.fromCharCode(...b.subarray(0, Math.min(64, b.byteLength))).trimStart();
    const isEbml = b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    const isFtyp = b.byteLength > 8 && String.fromCharCode(...b.subarray(4, 8)) === 'ftyp';
    const isZip = b[0] === 0x50 && b[1] === 0x4b;
    if (head.startsWith('<') || head.startsWith('{') || isZip || (!isEbml && !isFtyp && /\.(mkv|mp4|m4v|webm)(\?|$)/i.test(cand))) {
      try { reader.cancel(); } catch (_) {}
      throw new Error('non-media mirror ' + new URL(cand).hostname);
    }
    let sentFirst = false;
    const body = new ReadableStream({
      async pull(ctl) {
        if (!sentFirst) { sentFirst = true; ctl.enqueue(b); return; }
        const { done, value } = await reader.read();
        if (done) ctl.close(); else ctl.enqueue(value);
      },
      cancel() { try { reader.cancel(); } catch (_) {} },
    });
    return new Response(body, { status: r.status, headers: r.headers });
  };
  let up = null; let upErr = null;
  const tried = new Set();
  const attemptCand = async (cand) => {
    if (!cand || tried.has(cand)) throw new Error('dup');
    tried.add(cand);
    // HEAD probes some mirrors reject; probe with a 1-byte range and
    // synthesize the HEAD answer from Content-Range total below.
    const r = await fetchUp(cand, request.method === 'HEAD' ? 'bytes=0-0' : undefined);
    if (!(r.ok || r.status === 206)) {
      upErr = 'upstream ' + r.status + ' ' + new URL(cand).hostname;
      try { r.body && r.body.cancel(); } catch (_) {}
      throw new Error(upErr);
    }
    try {
      const ok = await sniffMedia(r, cand);
      return { r: ok, cand };
    } catch (e) {
      upErr = String(e && e.message || e).slice(0, 80);
      throw e;
    }
  };
  // Hedged race: start mirrors staggered so a fast R2/google mirror
  // wins alone, but a hanging/quota mirror no longer serializes the
  // whole header read (25s per dead mirror was the roulette).
  const raceCands = async (cands) => {
    const list = [...new Set(cands)].filter(c => c && !tried.has(c)).slice(0, 6);
    if (!list.length) return null;
    const jobs = list.map((cand, i) => (async () => {
      if (i) await new Promise(res => setTimeout(res, i * 1500));
      return attemptCand(cand);
    })());
    try {
      const win = await Promise.any(jobs);
      for (const j of jobs) j.then(w => { if (w.r !== win.r) try { w.r.body && w.r.body.cancel(); } catch (_) {} }).catch(() => {});
      target = win.cand;
      return win.r;
    } catch (_) { return null; }
  };
  if (landing) {
    // Winner pin: MSE header reads are many range requests; every
    // request re-rolling mirrors is what hung 4KHDHub Hindi rows.
    const win = landingWin.get(landing);
    if (win && win.exp > Date.now()) {
      try { const w = await attemptCand(win.url); up = w.r; target = w.cand; }
      catch (_) { landingWin.delete(landing); }
    }
    if (!up) up = await raceCands(landingCands);
    // Fresh resolves can mint a different mirror; race parallel
    // re-resolves instead of one serial retry of the same dead set.
    for (let round = 0; round < 2 && !up; round++) {
      const sets = await Promise.all([0, 1, 2].map(() =>
        resolveLandingCandidates(landing, refGiven ? ref : '').catch(() => [])));
      const fresh = [...new Set(sets.flat())];
      if (fresh.length) landingCache.set(landing, { cands: fresh, exp: Date.now() + 300000 });
      up = await raceCands(fresh);
    }
    if (!up) return Response.json({ error: 'landing mirrors failed', detail: upErr || '' }, { status: 502, headers: CORS });
    landingWin.set(landing, { url: target, exp: Date.now() + 1200000 });
    if (landingWin.size > 200) landingWin.delete(landingWin.keys().next().value);
  } else {
    try {
      const w = await attemptCand(target);
      up = w.r;
    } catch (e) {
      return Response.json({ error: 'upstream fetch failed', detail: upErr || String(e && e.message || e).slice(0, 80) }, { status: 502, headers: CORS });
    }
  }
  if (request.method === 'HEAD') {
    const out = new Headers({ ...CORS, 'Cache-Control': 'no-store', 'x-spy-relay': 'external-relay', 'accept-ranges': 'bytes' });
    const cr = up.headers.get('content-range') || '';
    const total = (cr.match(/\/(\d+)$/) || [])[1] || up.headers.get('content-length');
    if (total) out.set('content-length', total);
    out.set('content-type', up.headers.get('content-type') || 'application/octet-stream');
    try { up.body && up.body.cancel(); } catch (_) {}
    return new Response(null, { status: 200, headers: out });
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
  if (range && up.status === 200 && request.method !== 'HEAD') {
    // Upstream ignored Range: slice into a true 206 (incl. suffix).
    const total = parseInt(up.headers.get('content-length') || '0');
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (total && m && up.body) {
      let start, end;
      if (!m[1] && m[2]) { start = Math.max(0, total - Number(m[2])); end = total - 1; }
      else { start = Number(m[1] || 0); end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
      if (start < total && start <= end) {
        let skip = start, left = end - start + 1;
        const reader = up.body.getReader();
        const body = new ReadableStream({ async pull(ctl) {
          while (left > 0) { const { done, value } = await reader.read(); if (done) { left = 0; break; }
            let v = value;
            if (skip > 0) { if (v.byteLength <= skip) { skip -= v.byteLength; continue; } v = v.subarray(skip); skip = 0; }
            if (v.byteLength > left) v = v.subarray(0, left);
            left -= v.byteLength; ctl.enqueue(v); return; }
          ctl.close(); try { reader.cancel(); } catch (_) {}
        }, cancel() { try { reader.cancel(); } catch (_) {} } });
        out.set('content-range', `bytes ${start}-${end}/${total}`);
        out.set('content-length', String(end - start + 1));
        out.set('accept-ranges', 'bytes');
        return new Response(body, { status: 206, headers: out });
      }
    }
  }
  return new Response(up.body, { status: up.status, headers: out });
}
