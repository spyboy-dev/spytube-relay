import crypto from 'node:crypto';
// Dramachi/torrent searches share a small gate: every public title spawning
// both at once starved fetch until searches timed out (curl alone: 1.4s).
const searchGates={dramachi:{a:0,q:[]},torrent:{a:0,q:[]}};
const searchCache = new Map();
async function withSearchGate(fn,kind='torrent') { const g=searchGates[kind]||searchGates.torrent;
  if (g.a >= 2) { if (g.q.length >= 12) return []; await new Promise(r => g.q.push(r)); }
  else g.a++;
  // Slot handoff: when a waiter is woken it inherits the slot, so the
  // count only drops when nobody is queued. Decrement-then-wake let a
  // new arrival and the waiter both claim the same slot.
  try { return await fn(); } finally { const next = g.q.shift(); if (next) next(); else g.a--; }
}
async function httpsGetJson(u, headers = {}, timeoutMs = 12000) {
  try {
    const r = await fetch(u, { headers: { 'User-Agent': headers['User-Agent'] || 'Mozilla/5.0 (Linux; Android 14)', Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch (_) { return null; }
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
// HubCloud-family landing pages are the durable identity of a file; the
// R2 presigned URL extracted from them expires in 5-8h. Rows must carry
// the landing (&landing=) so the edge can re-resolve at tap time, and
// expired presigned rows with no landing are dead and filtered out.
const LANDING_HOST = /^(?:[^.]+\.)?(?:hubcloud\.[a-z]+|hubdrive\.[a-z]+|hubcdn\.[a-z]+|greenmotors\.[a-z]+|gamerxyt\.com)$/i;
function isLandingUrl(u) { try { return LANDING_HOST.test(new URL(u).hostname); } catch (_) { return false; } }
function signedExpiryMs(u) { try { const q = new URL(u).searchParams; const d = q.get('X-Amz-Date'), e = +q.get('X-Amz-Expires');
  if (!d || !e) return 0; const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(d); if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + e * 1000; } catch (_) { return 0; } }
function rowInner(s) { const u = s.downloadUrl || s.url || '';
  if (u.startsWith('/api/')) { try { return new URL('https://spytube.in' + u).searchParams.get('url') || ''; } catch (_) { return ''; } } return u; }
function rowLanding(s) { try { return new URL('https://spytube.in' + (s.url || '')).searchParams.get('landing') || ''; } catch (_) { return ''; } }
function isDeadRow(s) { const inn = rowInner(s);
  const land = rowLanding(s);
  // HubDrive landing pages carry no static download link (JS-only,
  // verified 2026-12-27): resolve fails on every egress. Drop the
  // exact dead mirror; HubCloud rows of the same file stay.
  try { if (/^hubdrive\./i.test(new URL(inn).hostname) && !/hubcloud\./i.test(land)) return true; } catch (_) {}
  if (isLandingUrl(inn)) return false; // edge resolves landing at tap
  // HDHub4U baked direct tokens with no landing are dead on arrival:
  // googleusercontent tokens are creator-IP bound (404 everywhere)
  // and ZipDisk workers.dev mirrors return Drive quota-exceeded 403.
  // With a landing retained they re-resolve fresh at tap; without
  // one there is nothing to retry, so drop instead of a dead tap.
  if (s.scraperName === 'HDHub4U' && !land &&
      /googleusercontent\.com|\.workers\.dev/i.test(inn)) return true;
  const exp = signedExpiryMs(inn);
  return !!(exp && exp < Date.now() + 120000 && !land); }

const TOP_FAST_SCRAPERS = [
  'k4khdhub',
  'k4khdhub-direct',
  'hdhub4u-direct',
  'streamflix',
  'castle',
  'nitro',
  'watchout'
];

// ---- nxsha v8 crypto (the provider's own WASM module) ----
// The provider moved off AES-CBC/CryptoJS: requests and replies are now
// XChaCha20-Poly1305 sealed inside its WASM module (nx.wasm, served by the
// provider as /k7v2m9qx.wasm), with the key baked into the module. Running the
// module itself keeps us in step with the wire format instead of chasing a
// rotated hex key.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const nxModule = await WebAssembly.compile(readFileSync(existsSync('/tmp/nx.wasm') ? '/tmp/nx.wasm' : new URL('./nx.wasm', import.meta.url)));
let nxMem = null;
function nxRandomFill(ptr, len) {
  const d = new Uint8Array(nxMem.buffer, ptr, len);
  for (let i = 0; i < d.length; i += 65536) crypto.getRandomValues(d.subarray(i, i + 65536));
}
let nxInstance = await WebAssembly.instantiate(nxModule, { env: { z4: nxRandomFill } });
let nxEx = nxInstance.exports;
nxMem = nxEx.memory;
const nxEncoder = new TextEncoder();
const nxDecoder = new TextDecoder();
function nxCall(fn, str) {
  const b = nxEncoder.encode(str);
  const p = nxEx.k0(b.length);
  new Uint8Array(nxEx.memory.buffer, p, b.length).set(b);
  const h = fn(p, b.length);
  const n = nxEx.u8();
  let out = null;
  if (h && n) out = nxDecoder.decode(new Uint8Array(nxEx.memory.buffer, h, n).slice());
  nxEx.w3(p, b.length);
  if (h) nxEx.w3(h, n);
  return out;
}
// MovieBox (oneroom) resolver, ported from the app's MovieBoxClient.kt h5 route.
// Guest session -> search -> play -> MP4/DASH sources. Resolver only: the phone
// fetches the media itself, so datacenter blocks on the CDN do not matter here.
const MB_BASE = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const MB_HOST = 'moviebox.ph';
const MB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

let mbToken = null;
let mbDomain = null;
let mbTokenAt = 0;

function mbHeaders(referer, token) {
  const h = {
    'User-Agent': MB_UA,
    'Referer': referer,
    'Origin': 'https://moviebox.ph',
    'X-Client-Info': '{"timezone":"Asia/Kolkata"}',
    'X-Request-Lang': 'en',
    'Accept': 'application/json',
  };
  if (token) h['Authorization'] = 'Bearer ' + token;
  return h;
}

async function mbHome() {
  const res = await fetch(`${MB_BASE}/home?host=${MB_HOST}`, { headers: mbHeaders('https://moviebox.ph/', null), signal: AbortSignal.timeout(12000) });
  const xu = res.headers.get('x-user');
  let token = null;
  try { token = JSON.parse(xu).token; } catch (e) {}
  try { await res.text(); } catch (e) {}
  if (token) { mbToken = token; mbTokenAt = Date.now(); }
  return token;
}

async function mbEnsureToken(force) {
  if (!force && mbToken && Date.now() - mbTokenAt < 30 * 60 * 1000) return mbToken;
  return mbHome();
}

async function mbRequest(method, path, body, referer = 'https://moviebox.ph/') {
  let token = await mbEnsureToken(false);
  if (!token) return null;
  const opts = { method, headers: mbHeaders(referer, token), signal: AbortSignal.timeout(12000) };
  if (method === 'POST') { opts.headers['Content-Type'] = 'application/json'; opts.body = body || '{}'; }
  let res = await fetch(MB_BASE + path, opts);
  const xu = res.headers.get('x-user');
  if (xu) { try { const t = JSON.parse(xu).token; if (t) { mbToken = t; mbTokenAt = Date.now(); } } catch (e) {} }
  if (!res.ok) {
    token = await mbEnsureToken(true);
    if (!token) return null;
    const retry = { method, headers: mbHeaders(referer, token), signal: AbortSignal.timeout(12000) };
    if (method === 'POST') { retry.headers['Content-Type'] = 'application/json'; retry.body = body || '{}'; }
    res = await fetch(MB_BASE + path, retry);
    if (!res.ok) return null;
  }
  try { return await res.json(); } catch (e) { return null; }
}

function normTitle(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

async function mbSearch(keyword) {
  const resp = await mbRequest('POST', `/subject/search?host=${MB_HOST}`, JSON.stringify({ keyword, page: 1, perPage: 20 }));
  const items = resp?.data?.items || resp?.data?.list || [];
  return items.map((s) => ({
    id: String(s.subjectId || ''),
    title: s.title || '',
    isSeries: Number(s.subjectType) === 2,
    year: (String(s.releaseDate || '').match(/(19|20)\d{2}/) || [null])[0],
    detailPath: s.detailPath || '',
  })).filter((s) => s.id && s.detailPath);
}

function mbPick(subjects, title, isTv, year) {
  const want = normTitle(title);
  const wantYear = year ? String(year) : null;
  return subjects
    .filter((s) => s.isSeries === isTv)
    .filter((s) => { const t = normTitle(s.title); return t === want || t === want + 'hindi'; })
    .filter((s) => !wantYear || !s.year || s.year === wantYear)
    .sort((a, b) => (normTitle(b.title) === want + 'hindi') - (normTitle(a.title) === want + 'hindi'))
    .slice(0, 3);
}

async function mbDomainGet() {
  if (mbDomain) return mbDomain;
  const resp = await mbRequest('GET', `/media-player/get-domain?host=${MB_HOST}`);
  const d = (resp?.data || '').toString().trim().replace(/\/$/, '');
  mbDomain = d || 'https://mzfi.me';
  return mbDomain;
}

function mbResolution(st) {
  const raw = st.resolutions ?? st.resolution ?? st.height;
  const vals = Array.isArray(raw) ? raw.map(Number)
    : String(raw == null ? '' : raw).split(/[,\s\[\]]+/).map(Number);
  const max = Math.max(...vals.filter((n) => Number.isFinite(n) && n > 0), 0);
  return max || 1080;
}


// MovieBox play v2: guest token + ECDH/HKDF session, HMAC-signed play call,
// AES-GCM sealed reply (provider moved off plain /subject/play, PLAY_V2_REQUIRED).
const MB_SITE = 'moviebox.ph';
let mbPlaySession = null;
function mbB64u(buf) {
  const b = new Uint8Array(buf); let out = '';
  for (let i = 0; i < b.length; i += 32768) out += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(out).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function mbUnB64u(str) {
  const t = String(str).replaceAll('-', '+').replaceAll('_', '/');
  const bin = atob(t + '='.repeat((4 - t.length % 4) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function mbPlaySessionGet() {
  if (mbPlaySession && mbPlaySession.expiresAt * 1000 > Date.now() + 10000) return mbPlaySession;
  const token = await mbEnsureToken(false);
  if (!token) return null;
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = mbB64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  const res = await fetch(MB_BASE + '/play/crypto/session', {
    method: 'POST',
    headers: { ...mbHeaders('https://moviebox.ph/', token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, client_public_key: pub }),
    signal: AbortSignal.timeout(12000),
  });
  const j = await res.json().catch(() => null);
  const f = j && j.crypto;
  if (!f || f.status !== 'ok') return null;
  const site = f.site || MB_SITE;
  const salt = mbUnB64u(f.salt);
  const serverPub = await crypto.subtle.importKey('raw', mbUnB64u(f.server_public_key), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: serverPub }, kp.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = (a) => new TextEncoder().encode(JSON.stringify(a));
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: info(['wefeed-play', 1, f.kid, site]) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const signKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: info(['wefeed-play-sign', 1, f.kid, site]) }, hkdf, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  mbPlaySession = { kid: f.kid, site, aes, signKey, expiresAt: Number(f.expires_at) || 0 };
  return mbPlaySession;
}
function mbCanon(url, kid, reqId, ts) {
  const enc = new TextEncoder();
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
  const bf = (v) => { const t = enc.encode(String(v)); const o = new Uint8Array(4 + t.length); o.set(u32(t.length)); o.set(t, 4); return o; };
  const pairs = [...url.searchParams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const parts = [enc.encode('wefeed-play-sign-v1'), u32(pairs.length), ...pairs.flatMap(([k, v]) => [bf(k), bf(v)]), bf(kid), bf(reqId), bf('1'), bf(ts)];
  const o = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let c = 0; for (const x of parts) { o.set(x, c); c += x.length; }
  return o;
}
const MB_FINGERPRINT = () => mbB64u(new TextEncoder().encode(JSON.stringify({
  v: 1,
  d: { c: ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', true], g: ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'], h: 8, m: 8, s: [1920, 1080], t: 'Asia/Kolkata', l: ['en-IN', 'en'], a: { b: [['Chromium', '148'], ['Google Chrome', '148'], ['Not.A/Brand', '99']], m: false, p: 'Windows', a: 'x86', t: '64', o: '', pv: '15.0.0' }, p: 'Win32', w: false },
  url: 'https://moviebox.ph/spa/videoPlayPage/movies/x', pId: '',
})));
async function mbPlayV2(sub, season, episode) {
  const sess = await mbPlaySessionGet();
  const token = await mbEnsureToken(false);
  if (!sess || !token) return null;
  const url = new URL(MB_BASE + '/subject/play/v2');
  url.search = new URLSearchParams({ subjectId: sub.id, se: season, ep: episode, detailPath: sub.detailPath, host: MB_HOST }).toString();
  const reqId = mbB64u(crypto.getRandomValues(new Uint8Array(16)));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = mbB64u(await crypto.subtle.sign('HMAC', sess.signKey, mbCanon(url, sess.kid, reqId, ts)));
  const referer = `https://moviebox.ph/spa/videoPlayPage/movies/${sub.detailPath}?id=${sub.id}&type=/movie/detail&detailSe=${season}&detailEp=${episode}&lang=en`;
  const res = await fetch(url, {
    headers: { ...mbHeaders(referer, token), 'X-Play-Key-Id': sess.kid, 'X-Play-Request-Id': reqId, 'X-Play-Sign-Version': '1', 'X-Play-Timestamp': ts, 'X-Play-Signature': sig, 'X-Play-Fingerprint': MB_FINGERPRINT() },
    signal: AbortSignal.timeout(12000),
  });
  const j = await res.json().catch(() => null);
  if (!j || j.code !== 0 || !j.data || !j.data.ciphertext) { mbPlaySession = null; return null; }
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: mbUnB64u(j.data.iv), additionalData: new TextEncoder().encode(JSON.stringify([1, sess.kid, sess.site, reqId])), tagLength: 128 },
    sess.aes, mbUnB64u(j.data.ciphertext));
  return JSON.parse(new TextDecoder().decode(pt));
}

async function movieboxSources({ title, isTv = false, season = 1, episode = 1, year = null }) {
  if (!title) return [];
  const queries = [title];
  const base = String(title).replace(/\s*\(\d{4}\)\s*/g, '').trim();
  if (base && base !== title) queries.push(base);
  const hindi = base + ' Hindi';
  queries.push(hindi);

  const seen = new Set();
  const subjects = [];
  for (const q of queries) {
    try {
      for (const s of await mbSearch(q)) { if (!seen.has(s.id)) { seen.add(s.id); subjects.push(s); } }
    } catch (e) {}
  }
  const matched = mbPick(subjects, base || title, isTv, year);
  if (!matched.length) return [];

  const domain = await mbDomainGet();
  const out = [];
  for (const sub of matched) {
    const data = await mbPlayV2(sub, isTv ? season : 0, isTv ? episode : 0).catch(() => null);
    if (!data || !data.hasResource) continue;
    for (const key of ['streams', 'dash', 'hls']) {
      const arr = data[key];
      if (!Array.isArray(arr)) continue;
      for (const st of arr) {
        const url = st.url || '';
        if (!url.startsWith('http')) continue;
        const size = Number(st.size || 0);
        if (size && size < 5 * 1024 * 1024) continue;
        const res = mbResolution(st);
        out.push({
          id: 'moviebox-' + out.length,
          url,
          downloadUrl: url,
          quality: res + 'p',
          height: res,
          size: size ? (size >= 1e9 ? (size / 1e9).toFixed(2) + ' GB' : Math.round(size / 1e6) + ' MB') : '',
          format: key === 'dash' || url.includes('.mpd') ? 'DASH' : 'MP4',
          language: /hindi/i.test(sub.title) ? 'Hindi' : 'English',
          scraperName: 'MovieBox',
          rawLabel: `MovieBox ${res}p`,
          isHls: key === 'hls' || url.includes('.m3u8'),
          headers: { Referer: 'https://moviebox.ph/', Origin: 'https://moviebox.ph', 'User-Agent': MB_UA },
        });
      }
    }
    if (out.length >= 8) break;
  }
  const dedup = new Map();
  for (const s of out) if (!dedup.has(s.url.split('?')[0])) dedup.set(s.url.split('?')[0], s);
  return [...dedup.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
}

// Dramachi (Asian dramas), ported from app DramachiClient.kt. Public API,
// no auth. Exact title+year match, season versions (Original/Dub/Hindi Dub).
async function dramachiSources({ title, isTv = false, season = 1, episode = 1, year = null }) {
  if (!title) return [];
  const BASE = 'https://api.nodeobjects.com/';
  const getJson = async (u) => (await httpsGetJson(u)) || (await httpsGetJson(u));
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/ 2021$/, '').trim();
  const search = await getJson(BASE + '?interface=search&q=' + encodeURIComponent(title) + '&filter=all&page=1');
  const data = (search && search.data) || [];
  let titleId = null;
  for (const item of data) {
    const itemIsMovie = /^(movies|movie)$/i.test(item.content || '');
    if (itemIsMovie === isTv) continue;
    const exact = norm(item.title) === norm(title) || norm(item.common_title) === norm(title)
      || norm(item.title) === norm(title) + ' ' + (year || '');
    if (!exact) continue;
    if (year && item.year && String(item.year) !== String(year)) continue;
    titleId = item.id || null;
    break;
  }
  console.log(new Date().toISOString(), 'dramachi search', title, year, 'results=' + data.length, 'id=' + titleId);
  if (!titleId) return [];
  const details = await getJson(BASE + '?interface=title_v2&id=' + encodeURIComponent(titleId));
  const seasons = details && details.seasons;
  if (!seasons) return [];
  const rips = [];
  for (const key of Object.keys(seasons)) {
    const seasonNum = (key.match(/\d+/) || [])[0];
    if (isTv && seasonNum && Number(seasonNum) !== season) continue;
    for (const ver of ((seasons[key] || {}).versions || [])) {
      if (!ver.rip) continue;
      const name = ver.version_name || '';
      const language = /hindi/i.test(name) ? 'Hindi' : /dub/i.test(name) ? 'Dub' : 'Original';
      rips.push([ver.rip, language]);
    }
  }
  const out = [];
  await Promise.all([...new Map(rips.map(r => [r[0] + '|' + r[1], r])).values()].map(async ([rip, language]) => {
    const eplist = await getJson(BASE + '?interface=eplist&season=' + encodeURIComponent(rip) + '&id=' + encodeURIComponent(titleId));
    for (const ep of ((eplist && eplist.episode_list) || [])) {
      if (isTv && episode) {
        const m = /E(\d+)/i.exec(ep.f_title || '');
        if (!m || Number(m[1]) !== episode) continue;
      }
      if (!ep.fid) continue;
      const file = await getJson(BASE + '?interface=getFile&fid=' + encodeURIComponent(ep.fid) + '&findex=' + encodeURIComponent(ep.disk || ''));
      const host = file && file.hostInfo && String(file.hostInfo.host || '').replace(/\/$/, '');
      const info = file && Array.isArray(file.fileInfo) && file.fileInfo[0];
      if (!host || !info || !info.url) continue;
      const rawUrl = String(info.url).replace(/^\//, '');
      const url = 'https://' + host + '/cdn/' + rawUrl;
      const quality = ep.quality || '720p';
      out.push({
        id: 'dramachi-' + out.length,
        // No Referer: any foreign Referer makes the CDN 302 to an HTML page.
        url: `/api/play-proxy?url=${encodeURIComponent(url)}&ref=`,
        downloadUrl: url,
        quality,
        height: nxHeight(quality) || 720,
        size: ep.size || '',
        format: /\.mkv(\?|$)/i.test(url) ? 'MKV' : /\.mpd(\?|$)/i.test(url) ? 'DASH' : 'MP4',
        language,
        scraperName: 'Dramachi',
        rawLabel: 'Dramachi ' + quality,
        isHls: /\.m3u8(\?|$)/i.test(url),
        headers: {},
      });
      if (!isTv) break;
    }
  }));
  console.log(new Date().toISOString(), 'dramachi rows', title, 'rips=' + rips.length, 'out=' + out.length);
  const dedup = new Map();
  for (const s of out) if (!dedup.has(s.downloadUrl.split('?')[0])) dedup.set(s.downloadUrl.split('?')[0], s);
  return [...dedup.values()];
}

// Stremio addon client, ported from app StremioAddonClient.kt. Addons are
// user-configured in the app; on web they come from STREMIO_ADDON_URLS
// (comma separated base URLs). None configured = no-op, same as app.
async function stremioSources({ title, isTv = false, season = 1, episode = 1, year = null, imdbId: givenImdbId = null }) {
  const addons = String((typeof process !== 'undefined' && process.env && process.env.STREMIO_ADDON_URLS) || 'https://hdhub.thevolecitor.qzz.io')
    .split(',').map(s => s.trim().replace(/\/$/, '').replace(/\/manifest\.json$/, '')).filter(s => s.startsWith('http'));
  if (!title || !addons.length) return [];
  const getJson = async (u) => {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
      return r.ok ? await r.json() : null;
    } catch (_) { return null; }
  };
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const type = isTv ? 'series' : 'movie';
  let imdbId = givenImdbId || null;
  const catalog = imdbId ? null : await getJson('https://v3-cinemeta.strem.io/catalog/' + type + '/top/search=' + encodeURIComponent(title) + '.json');
  for (const meta of ((catalog && catalog.metas) || [])) {
    if (norm(meta.name) !== norm(title)) continue;
    if (year && meta.releaseInfo && !String(meta.releaseInfo).startsWith(String(year))) continue;
    imdbId = meta.imdb_id || meta.id || null;
    break;
  }
  if (!imdbId) return [];
  const videoId = isTv ? imdbId + ':' + season + ':' + episode : imdbId;
  const out = [];
  // Addons in parallel: sequential fetches ate the caller's 10s race and
  // discarded every addon when one was slow (2026-12-26 HDHub wiring).
  await Promise.all(addons.map(async (base) => {
    const resp = await getJson(base + '/stream/' + type + '/' + videoId + '.json');
    for (const st of ((resp && resp.streams) || [])) {
      if (!st.url || !st.url.startsWith('http')) continue;
      // HDHub puts language/size/file info in description, not title, and
      // prepends donation/Discord externalUrl rows (already skipped above).
      const desc = String(st.description || '');
      const name = (st.name || '') + ' ' + (st.title || '') + ' ' + desc;
      if (/donation|discord/i.test(st.name || '') && !(st.behaviorHints && st.behaviorHints.videoSize)) continue;
      // Explicit height before 4K: '4KHDHub 1080p' is 1080p, not 2160p.
      const quality = /2160/.test(name) ? '2160p (4K)' : /1440/.test(name) ? '1440p' : /1080/.test(name) ? '1080p'
        : /720/.test(name) ? '720p' : /480/.test(name) ? '480p' : /360/.test(name) ? '360p'
        : /\b4k\b/i.test(st.name || '') ? '2160p (4K)' : '720p';
      const headers = (st.behaviorHints && st.behaviorHints.proxyHeaders && st.behaviorHints.proxyHeaders.request) || {};
      const language = /hindi|hin\b/i.test(name) ? 'Hindi' : /english|eng\b/i.test(name) ? 'English' : 'Original';
      const videoSize = Number(st.behaviorHints && st.behaviorHints.videoSize) || 0;
      const sizeMatch = desc.match(/(\d+(?:\.\d+)?)\s*(GB|MB)\b/i);
      const size = sizeMatch ? sizeMatch[1] + ' ' + sizeMatch[2].toUpperCase()
        : videoSize >= 1073741824 ? (videoSize / 1073741824).toFixed(2) + ' GB'
        : videoSize > 0 ? Math.round(videoSize / 1048576) + ' MB' : '';
      out.push({
        id: 'stremio-' + out.length,
        url: `/api/play-proxy?url=${encodeURIComponent(st.url)}&ref=${encodeURIComponent(base + '/')}`,
        downloadUrl: st.url,
        quality,
        height: nxHeight(quality) || 720,
        size,
        format: /\.m3u8(\?|$)/i.test(st.url) ? 'HLS' : /\.mpd(\?|$)/i.test(st.url) ? 'DASH'
          : /\.mkv\b|remux/i.test(name) || /\.mkv(\?|$)/i.test(st.url) || (st.behaviorHints && st.behaviorHints.notWebReady && !/\.mp4\b/i.test(name)) ? 'MKV' : 'MP4',
        language,
        scraperName: 'Stremio',
        rawLabel: (st.title || desc.split('\n')[0] || st.name || ('Stremio ' + quality)).slice(0, 140),
        isHls: /\.m3u8(\?|$)/i.test(st.url),
        headers,
      });
    }
  }));
  const dedup = new Map();
  for (const s of out) if (!dedup.has(s.downloadUrl.split('?')[0])) dedup.set(s.downloadUrl.split('?')[0], s);
  return [...dedup.values()];
}

// Torrent search, ported from app TorrentSearch.kt (JSON APIs subset:
// YTS, TPB/apibay, Knaben, TorrentsCSV, SolidTorrents). Rows carry a
// magnet as downloadUrl; web playback goes through the relay's
// cache-only torrent remux (server.mjs), never a Downloads entry.
const TORRENT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce', 'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce', 'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce', 'udp://open.stealth.si:80/announce',
  'udp://tracker.dler.org:6969/announce', 'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.openbittorrent.com:80/announce', 'http://tracker.dler.org:6969/announce',
  'https://tracker.tamersunion.org:443/announce',
];
function buildMagnet(hash, name) {
  return 'magnet:?xt=urn:btih:' + hash + '&dn=' + encodeURIComponent(name)
    + TORRENT_TRACKERS.map(t => '&tr=' + encodeURIComponent(t)).join('');
}
async function torrentSources({ title, isTv = false, season = 1, episode = 1, year = null }) {
  if (!title) return [];
  const epTag = 'S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0');
  const query = isTv ? title + ' ' + epTag : title + (year ? ' ' + year : '');
  const getJson = (u) => httpsGetJson(u, { 'User-Agent': USER_AGENT }, 9000);
  const enc = encodeURIComponent;
  const jobs = [];
  if (!isTv) jobs.push((async () => {
    for (const host of ['movies-api.accel.li', 'yts.pw', 'yts.lt', 'yts.bz']) {
      const j = await getJson('https://' + host + '/api/v2/list_movies.json?limit=50&query_term=' + enc(title));
      const movies = (j && j.data && j.data.movies) || null;
      if (!movies) continue;
      const out = [];
      for (const m of movies) {
        if (year && m.year && Number(m.year) !== Number(year)) continue;
        const base = m.title_long || m.title || 'Unknown';
        for (const t of (m.torrents || [])) {
          const hash = String(t.hash || '').toLowerCase();
          if (!/^[a-f0-9]{40}$/.test(hash)) continue;
          const name = base + ' [' + [t.quality, t.type].filter(Boolean).join(' ') + ']';
          out.push({ hash, name, size: Number(t.size_bytes || 0), seeders: Number(t.seeds || 0) });
        }
      }
      return out;
    }
    return [];
  })());
  jobs.push((async () => {
    let items = await getJson('https://apibay.org/q.php?q=' + enc(query));
    if (Array.isArray(items) && items.length === 1 && items[0].id === '0') items = await getJson('https://apibay.org/q.php?q=' + enc(query) + '&cat=0');
    const cats = new Set([201, 202, 207, 209, 205, 208]);
    return (Array.isArray(items) ? items : []).filter(it => cats.has(Number(it.category)) && it.id !== '0'
      && /^[a-f0-9]{40}$/i.test(it.info_hash || '') && !/^0+$/.test(it.info_hash))
      .map(it => ({ hash: it.info_hash.toLowerCase(), name: it.name || 'Unknown', size: Number(it.size || 0), seeders: Number(it.seeders || 0) }));
  })());
  jobs.push((async () => {
    const j = await getJson('https://api.knaben.org/v2/search?q=' + enc(query) + '&s=100&o=seeders&d=desc&c=2000000,3000000,6000000');
    return ((j && j.hits) || []).filter(h => /^(Movies|TV|Anime)/.test(h.category || '') && /^[a-f0-9]{40}$/i.test(h.hash || ''))
      .map(h => ({ hash: h.hash.toLowerCase(), name: String(h.title || h.hash).replace(/&amp;/g, '&'), size: Number(h.bytes || 0), seeders: Math.max(Number(h.seeders || 0), Number(h.liveSeeders || 0)) }));
  })());
  jobs.push((async () => {
    const j = await getJson('https://torrents-csv.com/service/search?q=' + enc(query) + '&size=100');
    return ((j && j.torrents) || []).filter(t => /^[a-f0-9]{40}$/i.test(t.infohash || ''))
      .map(t => ({ hash: t.infohash.toLowerCase(), name: t.name || t.infohash, size: Number(t.size_bytes || 0), seeders: Number(t.seeders || 0) }));
  })());
  jobs.push((async () => {
    const j = await getJson('https://solidtorrents.eu/api/v1/search?q=' + enc(query));
    return ((j && j.results) || []).filter(r => /^[a-f0-9]{40}$/i.test(r.infohash || ''))
      .map(r => ({ hash: r.infohash.toLowerCase(), name: r.title || r.infohash, size: Number(r.size || 0), seeders: Number(r.seeders || 0) }));
  })());
  // Hindi/dual releases rarely surface in the plain title search;
  // ask apibay+knaben explicitly so Hindi torrent rows exist at all.
  if (!isTv) {
    jobs.push((async () => {
      const items = await getJson('https://apibay.org/q.php?q=' + enc(query + ' Hindi'));
      const cats = new Set([201, 202, 207, 209, 205, 208]);
      return (Array.isArray(items) ? items : []).filter(it => cats.has(Number(it.category)) && it.id !== '0'
        && /^[a-f0-9]{40}$/i.test(it.info_hash || '') && !/^0+$/.test(it.info_hash))
        .map(it => ({ hash: it.info_hash.toLowerCase(), name: it.name || 'Unknown', size: Number(it.size || 0), seeders: Number(it.seeders || 0) }));
    })());
    jobs.push((async () => {
      const j = await getJson('https://api.knaben.org/v2/search?q=' + enc(query + ' Hindi') + '&s=50&o=seeders&d=desc&c=2000000,3000000,6000000');
      return ((j && j.hits) || []).filter(h => /^(Movies|TV|Anime)/.test(h.category || '') && /^[a-f0-9]{40}$/i.test(h.hash || ''))
        .map(h => ({ hash: h.hash.toLowerCase(), name: String(h.title || h.hash).replace(/&amp;/g, '&'), size: Number(h.bytes || 0), seeders: Math.max(Number(h.seeders || 0), Number(h.liveSeeders || 0)) }));
    })());
  }
  const all = (await Promise.all(jobs.map(p => p.catch(() => [])))).flat();
  console.log(new Date().toISOString(), 'torrent search', query, 'raw=' + all.length);
  // Strict match: every title token present; movie year must match when
  // the release name carries a year; TV must carry the exact episode tag
  // (or a season pack for the requested season).
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const tokens = norm(title).split(' ').filter(Boolean);
  const byHash = new Map();
  for (const r of all) {
    const n = ' ' + norm(r.name) + ' ';
    if (!tokens.every(t => n.includes(' ' + t + ' ') || n.includes(' ' + t))) continue;
    if (!isTv && year) {
      const years = [...r.name.matchAll(/\b(19|20)\d{2}\b/g)].map(m => m[0]);
      if (years.length && !years.includes(String(year))) continue;
    }
    if (isTv) {
      const epRe = new RegExp('s0?' + season + 'e0?' + episode + '\\b', 'i');
      const packRe = new RegExp('s0?' + season + '(?!e\\d)\\b.*(complete|pack)', 'i');
      if (!epRe.test(r.name) && !packRe.test(r.name)) continue;
    }
    if (r.size && r.size < 50 * 1024 * 1024) continue;
    const prev = byHash.get(r.hash);
    if (!prev || r.seeders > prev.seeders) byHash.set(r.hash, r);
  }
  const hindi = (name) => /hindi|dual/i.test(name);
  const rows = [...byHash.values()]
    .sort((a, b) => (hindi(b.name) - hindi(a.name)) || (b.seeders - a.seeders))
    .slice(0, 12);
  return rows.map((r, i) => {
    const height = /2160|4k/i.test(r.name) ? 2160 : /1440/.test(r.name) ? 1440 : /1080/.test(r.name) ? 1080
      : /720/.test(r.name) ? 720 : /480/.test(r.name) ? 480 : /360/.test(r.name) ? 360 : 0;
    const language = /hindi/i.test(r.name) ? 'Hindi' : /dual/i.test(r.name) ? 'Dual Audio' : 'English';
    const magnet = buildMagnet(r.hash, r.name);
    return {
      id: 'torrent-' + i,
      url: '/api/play-proxy?torrent=' + r.hash + '&dn=' + encodeURIComponent(r.name),
      downloadUrl: magnet,
      quality: height ? height + 'p' : 'Torrent',
      height,
      size: r.size ? (r.size >= 1e9 ? (r.size / 1e9).toFixed(2) + ' GB' : Math.round(r.size / 1e6) + ' MB') : '',
      format: /\.mkv\b/i.test(r.name) ? 'MKV' : 'MP4',
      language,
      scraperName: 'Torrent',
      rawLabel: r.name + (r.seeders ? ' | ' + r.seeders + ' seeders' : ''),
      isHls: false,
      seeders: r.seeders,
    };
  });
}

function getActiveKey() { return 'nxsha-v8-wasm'; }
async function refreshNxShaKey() { return null; }
function encrypt(plainText) { return nxCall(nxEx.f6, plainText); }
function decrypt(payload) { return nxCall(nxEx.d1, payload); }
// Provider rotates the sealing module every few days; a stale module opens
// nothing and every NxSha row silently vanishes. On decrypt failure,
// discover the current hash-named .wasm from the embed page chunks,
// validate it against the failing payload, then swap and persist it.
let nxRefreshAt = 0; let nxRefreshing = null;
async function refreshNxModule(failingHash) {
  if (nxRefreshing) return nxRefreshing;
  if (Date.now() - nxRefreshAt < 300000) return false;
  nxRefreshAt = Date.now();
  nxRefreshing = (async () => {
    try {
      const page = await (await fetch('https://nxsha.space/embed/movie/533535?lang=hi', { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) })).text();
      const chunks = [...new Set([...page.matchAll(/\/_next\/static\/chunks\/[^"']+\.js/g)].map((m) => m[0]))];
      const seen = new Set(chunks); const queue = [...chunks]; let wasmPath = null;
      for (let depth = 0; depth < 3 && queue.length && !wasmPath; depth++) {
        const batch = queue.splice(0, queue.length);
        for (const c of batch) {
          const js = await (await fetch('https://nxsha.space' + c, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) })).text().catch(() => '');
          const wm = js.match(/\/[a-f0-9]{8,}\.wasm/);
          if (wm) { wasmPath = wm[0]; break; }
          for (const m of js.matchAll(/[A-Za-z0-9_-]{8,}\.js/g)) {
            const p = '/_next/static/chunks/' + m[0];
            if (!seen.has(p)) { seen.add(p); queue.push(p); }
          }
        }
      }
      if (!wasmPath) return false;
      const bytes = Buffer.from(await (await fetch('https://nxsha.space' + wasmPath, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000) })).arrayBuffer());
      if (bytes.length < 10000 || bytes[0] !== 0x00 || bytes[1] !== 0x61) return false;
      const mod = await WebAssembly.compile(bytes);
      const inst = await WebAssembly.instantiate(mod, { env: { z4: nxRandomFill } });
      const ex = inst.exports;
      if (!ex.memory || !ex.f6 || !ex.d1 || !ex.k0 || !ex.u8 || !ex.w3) return false;
      const prevEx = nxEx; nxEx = ex; nxMem = ex.memory;
      const opened = failingHash ? decrypt(failingHash) : null;
      const roundTrip = decrypt(encrypt('{"probe":1}'));
      if ((failingHash && !opened) || !roundTrip || !roundTrip.includes('probe')) { nxEx = prevEx; nxMem = prevEx.memory; return false; }
      try { writeFileSync('/tmp/nx.wasm', bytes); } catch (_) {}
      console.log(new Date().toISOString(), 'nx module refreshed', wasmPath, bytes.length);
      return true;
    } catch (e) { console.log(new Date().toISOString(), 'nx module refresh failed', String(e && e.message || e)); return false; }
    finally { nxRefreshing = null; }
  })();
  return nxRefreshing;
}


function parseSourceInfo(rawLabel, scraper, url = '') {
  const cleanRaw = (rawLabel || '')
    .replace(/4k[\-_]?hdhub(?:\.[a-z]+)?/gi, '')
    .replace(/k4khdhub(?:[\-_]?direct)?/gi, '')
    .replace(/moviesdrive/gi, '');
  const qLower = cleanRaw.toLowerCase();
  const urlLower = (url || '').toLowerCase();

  let quality = 'Auto';
  let height = 0;

  if (qLower.includes('2160') || /\b4k\b/.test(qLower)) {
    quality = '4K (2160p)';
    height = 2160;
  } else if (qLower.includes('1440') || /\b2k\b/.test(qLower)) {
    quality = '1440p';
    height = 1440;
  } else if (qLower.includes('1080') || qLower.includes('fhd')) {
    if (urlLower.includes('/720/') && !urlLower.includes('/1080/')) {
      quality = '720p';
      height = 720;
    } else {
      quality = '1080p';
      height = 1080;
    }
  } else if (qLower.includes('uhd')) {
    quality = '4K (2160p)';
    height = 2160;
  } else if (qLower.includes('720') || (qLower.includes('hd') && !qLower.includes('hdhub'))) {
    quality = '720p';
    height = 720;
  } else if (qLower.includes('480') || qLower.includes('sd')) {
    quality = '480p';
    height = 480;
  } else if (qLower.includes('360')) {
    quality = '360p';
    height = 360;
  }

  // Fallback to URL resolution tags if quality is still Auto
  if (height === 0) {
    if (urlLower.includes('/2160/') || urlLower.includes('/4k/')) {
      quality = '4K (2160p)';
      height = 2160;
    } else if (urlLower.includes('/1080/')) {
      quality = '1080p';
      height = 1080;
    } else if (urlLower.includes('/720/')) {
      quality = '720p';
      height = 720;
    } else if (urlLower.includes('/480/')) {
      quality = '480p';
      height = 480;
    } else if (scraper === 'streamflix') {
      quality = '1080p';
      height = 1080;
    }
  }

  // Extract size (e.g. 41.84 GB, 850MB, 2.4 GB); take the last bracketed size if multiple exist
  const allSizes = [...cleanRaw.matchAll(/(\d+(?:\.\d+)?\s*(?:GB|MB|gb|mb))/g)];
  const size = allSizes.length > 0
    ? allSizes[allSizes.length - 1][1].toUpperCase().replace(/\s+/g, ' ')
    : (height >= 1080 ? 'Full HD' : (height === 720 ? '720p HD' : 'Fast HLS'));

  // Extract format tags (HDR, 10bit, HEVC, BluRay, etc.)
  const tags = [];
  if (qLower.includes('hdr') || qLower.includes('dovi') || qLower.includes('dolbyvision')) tags.push('HDR');
  if (qLower.includes('10bit') || qLower.includes('10-bit')) tags.push('10-bit');
  if (qLower.includes('hevc') || qLower.includes('x265') || qLower.includes('h.265') || qLower.includes('h265')) tags.push('HEVC');
  if (qLower.includes('bluray') || qLower.includes('blu-ray')) tags.push('BluRay');
  if (qLower.includes('web-dl') || qLower.includes('webrip')) tags.push('WEB-DL');
  if (qLower.includes('hls') || rawLabel.includes('.m3u8')) tags.push('Fast HLS');

  const format = tags.length ? tags.join(' • ') : (quality !== 'Auto' ? quality : 'Adaptive Stream');

  const detectedLangs = [];
  if (qLower.includes('hindi') || qLower.includes('hin') || qLower.includes('हिन्दी')) detectedLangs.push('Hindi');
  if (qLower.includes('english') || qLower.includes('eng')) detectedLangs.push('English');
  if (qLower.includes('tamil') || qLower.includes('tam')) detectedLangs.push('Tamil');
  if (qLower.includes('telugu') || qLower.includes('tel')) detectedLangs.push('Telugu');
  if (qLower.includes('bengali') || qLower.includes('ben')) detectedLangs.push('Bengali');
  if (qLower.includes('malayalam') || qLower.includes('mal')) detectedLangs.push('Malayalam');
  if (qLower.includes('kannada') || qLower.includes('kan')) detectedLangs.push('Kannada');
  if (qLower.includes('marathi') || qLower.includes('mar')) detectedLangs.push('Marathi');
  if (qLower.includes('punjabi') || qLower.includes('pan')) detectedLangs.push('Punjabi');
  if (qLower.includes('gujarati') || qLower.includes('guj')) detectedLangs.push('Gujarati');
  if (qLower.includes('korean') || qLower.includes('kor')) detectedLangs.push('Korean');
  if (qLower.includes('japanese') || qLower.includes('jpn') || qLower.includes('jap')) detectedLangs.push('Japanese');
  if (qLower.includes('spanish') || qLower.includes('spa')) detectedLangs.push('Spanish');
  if (qLower.includes('french') || qLower.includes('fre') || qLower.includes('fra')) detectedLangs.push('French');
  if (qLower.includes('german') || qLower.includes('ger') || qLower.includes('deu')) detectedLangs.push('German');

  const language = detectedLangs.length ? detectedLangs.join(', ') : 'Default';

  const isDirectProvider =
    scraper === 'k4khdhub' ||
    scraper === 'moviesdrive' ||
    scraper === 'k4khdhub-direct' ||
    scraper === 'hdhub4u-direct';
  const scraperName = scraper === 'hdhub4u-direct' ? 'HDHub4U' : isDirectProvider ? '4KHDHub' : 'NxSha';

  return { quality, height, size, format, language, scraperName };
}

async function resolveHubCdn(inputUrl) {
  try {
    const res = await fetch(inputUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(9000)
    });
    if (!res.ok) return null;
    const html = await res.text();
    const rMatch = html.match(/[?&]r=([A-Za-z0-9+/=_-]+)/);
    if (rMatch && rMatch[1]) {
      const decoded = Buffer.from(rMatch[1], 'base64').toString('utf8');
      const linkMatch = decoded.match(/[?&]link=([^&"'\s]+)/);
      if (linkMatch && linkMatch[1]) {
        return decodeURIComponent(linkMatch[1]);
      }
    }
    return null;
  } catch {
    return null;
  }
}


// ---- nxsha v9 flow -------------------------------------------------------
// The provider replaced the embed scrape with two sealed JSON calls: /api/servers
// lists providers, /api/sources returns the streams for one provider. Both
// replies come back as {"_hash": "v8..."} and must be opened with their module.
async function nxSealed(path, obj) {
  const sealed = encrypt(JSON.stringify(obj));
  const res = await fetch('https://nxsha.space' + path + '?q=' + encodeURIComponent(sealed), {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': '*/*',
      'Referer': 'https://nxsha.space/',
      'Origin': 'https://nxsha.space',
    },
    signal: AbortSignal.timeout(6500),
  });
  if (!res.ok) return null;
  const j = await res.json().catch(() => null);
  if (!j) return null;
  if (j._hash) {
    let opened = null;
    try { opened = decrypt(j._hash); } catch (e) { opened = null; }
    if (!opened && await refreshNxModule(j._hash)) {
      // Request was sealed with the old module; re-seal and retry once.
      const sealed2 = encrypt(JSON.stringify(obj));
      const res2 = await fetch('https://nxsha.space' + path + '?q=' + encodeURIComponent(sealed2), {
        headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*', 'Referer': 'https://nxsha.space/', 'Origin': 'https://nxsha.space' },
        signal: AbortSignal.timeout(6500),
      }).catch(() => null);
      if (!res2 || !res2.ok) return null;
      const j2 = await res2.json().catch(() => null);
      if (!j2 || !j2._hash) return j2;
      try { opened = decrypt(j2._hash); } catch (e) { return null; }
    }
    try { return JSON.parse(opened); } catch (e) { return null; }
  }
  return j;
}

function nxHeight(q) {
  const s = String(q || '');
  const m = s.match(/(\d{3,4})\s*p/i);
  if (m) return Number(m[1]);
  if (/4k|2160/i.test(s)) return 2160;
  return 0;
}

async function nxAllSources(tmdbId, isTv, season, episode, wantFull = false) {
  const base = { tmdbId: Number(tmdbId), type: isTv ? 'tv' : 'movie', season: season || 1, episode: episode || 1 };
  const servers = await nxSealed('/api/servers', base);
  const list = (servers && servers.servers) || [];
  const providers = list
    .filter((s) => s && !s.isDisable && s.status !== 'offline')
    .sort((a, b) => (a.position || 0) - (b.position || 0))
    .map((s) => s.scraper || String(s.id))
    .slice(0, 16);
  // Cap provider fan-out per leader: 16 parallel fetches x 4 leaders
  // was 64 concurrent upstream bodies on a 512MB instance.
  let nxActive = 0; const nxQueue = [];
  const nxRun = async (p) => {
    if (nxActive >= 8) await new Promise((r) => nxQueue.push(r)); else nxActive++;
    try { return await nxSealed('/api/sources', { ex_lang: true, provider: p, ...base }); }
    finally { const n = nxQueue.shift(); if (n) n(); else nxActive--; }
  };
  const tracked = providers.map((p) => {
    const pr = nxRun(p).catch(() => null);
    pr.then((v) => { pr.__done = 1; pr.__v = v; });
    return pr;
  });
  // Fast path: do not let the slowest of 16 servers gate playback. Return
  // once enough Hindi HLS has arrived, or at a hard cap; late replies are
  // picked up by the relay's stale-while-revalidate refresh.
  const nxStart = Date.now();
  while (true) {
    const done = tracked.filter((p) => p.__done);
    const goodHindi = (x) => x && /hindi/i.test(x.label || '') && !/fgfdh\.alessiorizzo0127|itsnitrox|limtx|tiktokcdn/i.test(x.url || '') && (/\.m3u8|master\.txt/i.test(x.url || '') || /catflix|nxstreamhub/i.test(x.url || ''));
    const hindiHls = done.reduce((n, p) => n + (((p.__v && p.__v.sources) || []).filter(goodHindi).length), 0);
    const elapsed = Date.now() - nxStart;
    if (done.length === tracked.length) break;
    // Full-list refresh waits for late sub-providers (k4khdhub/hdhub4u rows
    // arrive last and were discarded by the early Hindi break).
    if (wantFull && elapsed < 20000) { await new Promise((r) => setTimeout(r, 90)); continue; }
    const hindiKnown = done.reduce((n, p) => n + (((p.__v && p.__v.sources) || []).filter((x) => goodHindi(x) && (nxHeight(x.quality) || nxHeight(x.label)) > 0).length), 0);
    // One Hindi row is not fallback: wait for a second known-height Hindi
    // alternate, and never cut at 6s with only a height-0 limtx row
    // (2026-12-24 19:42 IST Dune Hindi died, player fell to English).
    if (hindiKnown >= 2 && elapsed > 2500) break;
    if (hindiKnown >= 1 && elapsed > 5000) break;
    if (hindiHls >= 3 && elapsed > 8000) break;
    if (elapsed > 9500) break;
    await new Promise((r) => setTimeout(r, 90));
  }
  const replies = tracked.map((p) => (p.__done ? p.__v : null));
  const out = [];
  replies.forEach((r, i) => {
    const srcs = (r && r.sources) || [];
    for (const s of srcs) {
      if (!s || !s.url) continue;
      if (s.type === 'embed' || /\/play\/tt\d+/i.test(s.url) || /vixolity/i.test(providers[i]||'') || /vixolity/i.test(s.url)) continue;
      const quality = s.quality || 'Auto';
      const isHls = (/\.m3u8|master\.txt/i.test(s.url) || s.type === 'hls') && !/fgfdh\.alessiorizzo0127|\.mpd(\?|$)/i.test(s.url); // alessiorizzo rows are DASH/HEVC even when labelled hls
      // Retain the landing: HDHub4U/4KHDHub direct tokens in s.url are
      // IP/quota-bound to the extractor; org_uri carries the durable
      // hubcloud/hubcdn landing that re-resolves at tap time. Dropping
      // it left exact rows with no landing param, so neither the edge
      // mirror retry nor the frontend Render retry ever triggered.
      const landingCand = [s.org_uri, s.url].find(u => u && isLandingUrl(u)) || '';
      out.push({
        id: s.id || ('nx-' + out.length),
        url: `/api/play-proxy?url=${encodeURIComponent(s.url)}&ref=${encodeURIComponent('https://nxsha.space/')}&av=2` +
          (landingCand && landingCand !== s.url ? `&landing=${encodeURIComponent(landingCand)}` : ''),
        downloadUrl: s.url,
        quality: quality,
        height: nxHeight(quality) || nxHeight(s.label),
        size: s.size || '',
        format: /\.mkv(\?|&|$)/i.test(decodeURIComponent(s.url)) ? 'MKV' : (s.type || (isHls ? 'HLS' : 'MP4')),
        language: s.label || 'Hindi',
        scraperName: /k4khdhub/.test(providers[i]||'') ? '4KHDHub' : /hdhub4u/.test(providers[i]||'') ? 'HDHub4U' : 'NxSha',
        rawLabel: s.label || quality,
        isHls: isHls,
        headers: s.headers || {},
      });
    }
  });
  return out;
}

async function fetchSubtitles(tmdbId, isTv, season = 1, episode = 1, givenImdbId = null) {
  try {
    const type = isTv ? 'tv' : 'movie';
    let imdbId = givenImdbId || null;
    const tmdbKey = (typeof process !== 'undefined' && process.env && process.env.TMDB_API_KEY) || '';
    if (!imdbId && tmdbKey) {
      const tmdbRes = await fetch(`https://api.themoviedb.org/3/${type}/${tmdbId}/external_ids?api_key=${encodeURIComponent(tmdbKey)}`, {
        headers: { 'User-Agent': USER_AGENT }
      });
      if (!tmdbRes.ok) return [];
      const tmdbData = await tmdbRes.json();
      imdbId = tmdbData.imdb_id;
    }
    if (!imdbId) return [];

    const subUrl = isTv
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${imdbId}:${season}:${episode}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${imdbId}.json`;

    const subRes = await fetch(subUrl, { headers: { 'User-Agent': USER_AGENT } });
    if (!subRes.ok) return [];
    const subData = await subRes.json();
    if (!subData.subtitles || !Array.isArray(subData.subtitles)) return [];

    const langMap = {
      eng: 'English',
      hin: 'Hindi',
      spa: 'Spanish',
      fre: 'French',
      ara: 'Arabic',
      ben: 'Bengali',
      ger: 'German',
      deu: 'German',
      ita: 'Italian',
      por: 'Portuguese',
      rus: 'Russian',
      jpn: 'Japanese',
      kor: 'Korean',
      zho: 'Chinese'
    };

    const seen = new Set();
    const result = [];
    for (const item of subData.subtitles) {
      if (!item.url) continue;
      const lang = (item.lang || 'eng').toLowerCase();
      if (!seen.has(lang)) {
        seen.add(lang);
        result.push({
          url: item.url,
          lang,
          label: langMap[lang] || lang.toUpperCase()
        });
      }
    }
    return result;
  } catch {
    return [];
  }
}

async function queryScraper(scraper, tmdbId, type, season, episode, embedUrl, isRetry = false) {
  try {
    const activeKey = getActiveKey();
    const payload = JSON.stringify({
      provider: scraper,
      tmdbId: String(tmdbId),
      type,
      ...(season ? { season: Number(season) } : {}),
      ...(episode ? { episode: Number(episode) } : {}),
      ex_lang: true,
      _req_ts: Date.now(),
      _req_salt: Math.random().toString(36).substring(2, 12)
    });

    const encryptedQ = encodeURIComponent(encrypt(payload, activeKey));
    const endpoint = `https://nxsha.space/api/sources?q=${encryptedQ}`;

    const res = await fetch(endpoint, {
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': embedUrl,
        'Origin': 'https://nxsha.space'
      },
      signal: AbortSignal.timeout(7000)
    });

    if (!res.ok) {
      if ((res.status === 400 || res.status === 403) && !isRetry) {
        await refreshNxShaKey();
        return queryScraper(scraper, tmdbId, type, season, episode, embedUrl, true);
      }
      return { sources: [], subtitles: [] };
    }
    const text = await res.text();
    if (!text.startsWith('{')) return { sources: [], subtitles: [] };
    const json = JSON.parse(text);
    if (!json._hash) return { sources: [], subtitles: [] };

    let data;
    try {
      data = JSON.parse(decrypt(json._hash, activeKey));
    } catch (_) {
      // A stale key still gets a 200 with a _hash that will not decrypt.
      // Rotate to a validated key and retry once with the fresh one.
      if (isRetry) return { sources: [], subtitles: [] };
      const rotated = await refreshNxShaKey();
      if (!rotated || rotated === activeKey) return { sources: [], subtitles: [] };
      return queryScraper(scraper, tmdbId, type, season, episode, embedUrl, true);
    }
    const sources = [];
    const subtitles = [];

    if (Array.isArray(data.sources)) {
      const candidateList = data.sources.filter(src => {
        if (!src || !src.url || src.isEmbed) return false;
        const u = (src.org_uri && !src.org_uri.includes('workers.dev')) ? src.org_uri : src.url;
        if (u.includes('pixel.hubcloud') || u.includes('negn6f')) {
          return false;
        }
        return true;
      });

      const processed = await Promise.all(
        candidateList.map(async (src, i) => {
          if (!src.url || src.isEmbed) return null;

          let playableUrl = (src.org_uri && !src.org_uri.includes('workers.dev')) ? src.org_uri : src.url;
          if (playableUrl.includes('spytube-proxy.spyboy.workers.dev')) return null;
          if (playableUrl.includes('cdn.itsnitrox.tech')) return null;

          if (playableUrl.includes('workers.dev/?url=')) {
            const m = playableUrl.match(/workers\.dev\/\?url=([^&]+)/);
            if (m && m[1]) {
              playableUrl = decodeURIComponent(m[1]);
            }
          }

          let landingUrl = '';
          if (playableUrl.includes('hubcdn.')) {
            const resolvedCdn = await resolveHubCdn(playableUrl);
            if (resolvedCdn) { landingUrl = playableUrl; playableUrl = resolvedCdn; }
          }
          if (isLandingUrl(playableUrl)) landingUrl = playableUrl;

          // Skip HTML landing/embed pages
          if (
            playableUrl.includes('#') ||
            playableUrl.includes('hubstream') ||
            playableUrl.includes('hdstream4u') ||
            playableUrl.includes('pixeldrain.dev/u/') ||
            (!isLandingUrl(playableUrl) &&
              (playableUrl.includes('/drive/') || playableUrl.includes('/file/')) &&
              !playableUrl.includes('pixeldrain.dev/api/file/') &&
              !playableUrl.includes('/api/play-proxy') &&
              !playableUrl.includes('.m3u8') &&
              !playableUrl.includes('.mp4'))
          ) {
            return null;
          }

          const raw = [src.quality, src.title, src.language, src.label].filter(Boolean).join(' ');
          const cleanRaw = raw
            .replace(/\b(?:4khdhub|k4khdhub|hdhub4u|hubcloud|hubdrive|hubcdn|moviesdrive|zipdisk|fsl|pixel|nxsha|castle|awsind|purstream|rive|streamflix|filmyfly|bdxs|stvv|watchout|showbox|mahalala)(?:\.[a-z]+)?\b/gi, '')
            .replace(/\[NX\]/gi, '')
            .replace(/\s+\|\s+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const info = parseSourceInfo(raw, scraper, playableUrl);

          const isDirectFile =
            playableUrl.includes('cloudflarestorage.com') ||
            playableUrl.includes('video-downloads.googleusercontent.com') ||
            playableUrl.includes('storage.googleapis.com') ||
            (playableUrl.includes('.workers.dev/') && !playableUrl.includes('catflix.nxstreamhub.workers.dev'));

          const needsStreamProxy =
            isDirectFile ||
            isLandingUrl(playableUrl) ||
            playableUrl.includes('catflix.nxstreamhub.workers.dev') ||
            playableUrl.includes('nxstreamhub.workers.dev');

          const finalStreamUrl = needsStreamProxy
            ? `/api/play-proxy?url=${encodeURIComponent(playableUrl)}&ref=https%3A%2F%2Fnxsha.space%2F` +
              (landingUrl && landingUrl !== playableUrl ? `&landing=${encodeURIComponent(landingUrl)}` : '')
            : playableUrl;
          const safeDownloadUrl = playableUrl;

          const isHlsStream =
            !isDirectFile &&
            (playableUrl.includes('.m3u8') ||
              playableUrl.toLowerCase().includes('hls') ||
              playableUrl.includes('catflix.nxstreamhub.workers.dev') ||
              playableUrl.includes('getm3u8'));

          return {
            id: `spytube-src-${scraper}-${i}`,
            url: finalStreamUrl,
            downloadUrl: safeDownloadUrl,
            quality: info.quality,
            height: info.height,
            size: info.size,
            format: info.format,
            language: info.language,
            scraperName: info.scraperName,
            rawLabel: cleanRaw,
            isHls: isHlsStream
          };
        })
      );

      for (const item of processed) {
        if (item) sources.push(item);
      }
    }

    if (Array.isArray(data.subtitles)) {
      for (const s of data.subtitles) {
        const url = s.url || s.file;
        if (!url) continue;
        subtitles.push({
          url,
          lang: s.lang || 'en',
          label: s.label || (s.lang || 'en').toUpperCase()
        });
      }
    }

    return { sources, subtitles };
  } catch {
    return { sources: [], subtitles: [] };
  }
}

function rot13(s) {
  return s.replace(/[a-zA-Z]/g, c => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
  });
}

function decodeGreenMotorsToken(token) {
  try {
    const s1 = Buffer.from(token, 'base64').toString('utf8');
    const s2 = Buffer.from(s1, 'base64').toString('utf8');
    const s3 = rot13(s2);
    const s4 = Buffer.from(s3, 'base64').toString('utf8');
    const json = JSON.parse(s4);
    if (!json.o) return null;
    return Buffer.from(json.o, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

async function resolveHubCloud(buttonUrl, pageReferer = '') {
  try {
    let hubUrl = buttonUrl;

    if (hubUrl.includes('greenmotors')) {
      const res = await fetch(hubUrl, {
        headers: { 'User-Agent': USER_AGENT, 'Referer': pageReferer || 'https://4khdhub.lol/' },
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) {
        const html = await res.text();
        const tokenMatch = html.match(/s\(\s*['"]o['"]\s*,\s*['"]([^'"]+)['"]/);
        if (tokenMatch) {
          const decoded = decodeGreenMotorsToken(tokenMatch[1]);
          if (decoded) hubUrl = decoded;
        }
      }
    }

    if (!hubUrl) return null;

    if (
      hubUrl.includes('.mkv') ||
      hubUrl.includes('.mp4') ||
      hubUrl.includes('.cloudflarestorage.com') ||
      hubUrl.includes('storage.googleapis.com') ||
      hubUrl.includes('video-downloads.googleusercontent.com')
    ) {
      return hubUrl;
    }

    if (!hubUrl.includes('hubcloud') && !hubUrl.includes('hubdrive') && !hubUrl.includes('gamerxyt')) {
      return null;
    }

    let res1 = null;
    try {
      res1 = await fetch(hubUrl, {
        headers: { 'User-Agent': USER_AGENT, 'Referer': 'https://greenmotors.cc/' },
        signal: AbortSignal.timeout(15000)
      });
    } catch (_) {}

    if ((!res1 || !res1.ok) && hubUrl.includes('hubcloud.pw')) {
      for (const mirror of ['hubcloud.ist', 'hubcloud.club', 'hubcloud.co']) {
        try {
          const mirrorUrl = hubUrl.replace('hubcloud.pw', mirror);
          const mRes = await fetch(mirrorUrl, {
            headers: { 'User-Agent': USER_AGENT, 'Referer': 'https://greenmotors.cc/' },
            signal: AbortSignal.timeout(15000)
          });
          if (mRes && mRes.ok) {
            res1 = mRes;
            hubUrl = mirrorUrl;
            break;
          }
        } catch (_) {}
      }
    }

    if (!res1 || !res1.ok) return null;
    const html1 = await res1.text();

    const gamerMatch = html1.match(/href=["'](https:\/\/gamerxyt\.com\/hubcloud\.php\?[^"']+)["']/);
    const gamerUrl = gamerMatch ? gamerMatch[1].replace(/&amp;/g, '&') : null;

    let finalHtml = html1;
    if (gamerUrl) {
      try {
        const res2 = await fetch(gamerUrl, {
          headers: { 'User-Agent': USER_AGENT, 'Referer': hubUrl },
          signal: AbortSignal.timeout(15000)
        });
        if (res2.ok) {
          finalHtml = await res2.text();
        }
      } catch (_) {}
    }

    const r2Match = finalHtml.match(/href=["'](https:\/\/[^"']*\.cloudflarestorage\.com[^"']+)["']/i);
    if (r2Match) return r2Match[1].replace(/&amp;/g, '&');

    const gcsMatch = finalHtml.match(/href=["'](https:\/\/storage\.googleapis\.com\/[^"']+)["']/i);
    if (gcsMatch) return gcsMatch[1].replace(/&amp;/g, '&');

    const guserMatch = finalHtml.match(/href=["'](https:\/\/video-downloads\.googleusercontent\.com\/[^"']+)["']/i);
    if (guserMatch) return guserMatch[1].replace(/&amp;/g, '&');

    const workersMatch = finalHtml.match(/href=["'](https:\/\/[^"']*\.workers\.dev\/[^"']+)["']/i);
    if (workersMatch) return workersMatch[1].replace(/&amp;/g, '&');

    const gpdlMatch = finalHtml.match(/href=["'](https:\/\/gpdl\.hubcloud\.[^/]+\/[^"']+)["']/i);
    if (gpdlMatch) return gpdlMatch[1].replace(/&amp;/g, '&');

    const ffMatch = finalHtml.match(/href=["'](https:\/\/fuckingfast\.[^/]+\/[^"']+)["']/i);
    if (ffMatch) return ffMatch[1].replace(/&amp;/g, '&');

    const pixelMatch = finalHtml.match(/href=["'](https:\/\/pixeldrain\.[^/]+\/u\/([a-zA-Z0-9_-]+))["']/i);
    if (pixelMatch && pixelMatch[2] !== 'negn6f') return `https://pixeldrain.dev/api/file/${pixelMatch[2]}`;

    return null;
  } catch {
    return null;
  }
}

// Tap-time landing resolution for the edge worker: hubcloud-family
// zones 403 Cloudflare Worker egress and send no CORS headers, so
// neither edge fetch nor browser fetch can read the landing page.
// This returns only the direct URL (metadata, like extraction JSON);
// playback bytes go browser<->edge<->file host, never through here.
export async function resolveLandingUrl(landing, ref = '') {
  try {
    if (!isLandingUrl(landing)) return null;
    if (/hubcdn/i.test(landing)) return await resolveHubCdn(landing);
    if (/hubdrive/i.test(landing)) {
      const res = await fetch(landing, { headers: { 'User-Agent': USER_AGENT, 'Referer': ref || 'https://4khdhub.lol/' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) return null;
      const html = await res.text();
      const m = html.match(/href=["'](https:\/\/(?:[^"']*\.)?hubcloud\.[a-z]+\/drive\/(?!admin["'/])[^"']+)["']/i);
      return m ? await resolveHubCloud(m[1].replace(/&amp;/g, '&'), landing) : null;
    }
    return await resolveHubCloud(landing, ref);
  } catch (_) { return null; }
}

async function query4KHDHubDirectStreams(title, isTv, season, episode) {
  if (!title) return [];
  try {
    const cleanTitle = title
      .replace(/\(\d{4}\)/g, '')
      .replace(/[:\-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const query = encodeURIComponent(cleanTitle);
    const searchUrl = `https://4khdhub.lol/?s=${query}`;

    let searchRes = await fetch(searchUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6500)
    });
    if (!searchRes.ok) return [];
    let searchHtml = await searchRes.text();

    const cardRegex = /<a\s+href="([^"]+)"\s+class="movie-card"[^>]*>([\s\S]*?)<\/a>/g;
    let cards = [];
    let cardMatch;
    while ((cardMatch = cardRegex.exec(searchHtml)) !== null) {
      const href = cardMatch[1];
      const cardInner = cardMatch[2];
      const titleMatch = cardInner.match(/<h3\s+class="movie-card-title">([^<]+)<\/h3>/);
      const cardTitle = titleMatch ? titleMatch[1].trim() : '';
      const isCardTv = cardInner.includes('Series') || cardInner.includes('Season') || href.includes('-series-') || href.includes('-season-');
      const formats = [...cardInner.matchAll(/<span\s+class="movie-card-format"[^>]*>([^<]+)<\/span>/g)].map(m => m[1]);
      cards.push({ href, title: cardTitle, isCardTv, formats });
    }

    if (cards.length === 0 && (title.includes(':') || title.includes('-'))) {
      const sub = title.split(/[:\-]/).pop().replace(/\(\d{4}\)/g, '').trim();
      if (sub.length > 2) {
        const subRes = await fetch(`https://4khdhub.lol/?s=${encodeURIComponent(sub)}`, {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(5000)
        });
        if (subRes.ok) {
          const subHtml = await subRes.text();
          while ((cardMatch = cardRegex.exec(subHtml)) !== null) {
            const href = cardMatch[1];
            const cardInner = cardMatch[2];
            const titleMatch = cardInner.match(/<h3\s+class="movie-card-title">([^<]+)<\/h3>/);
            const cardTitle = titleMatch ? titleMatch[1].trim() : '';
            const isCardTv = cardInner.includes('Series') || cardInner.includes('Season') || href.includes('-series-') || href.includes('-season-');
            const formats = [...cardInner.matchAll(/<span\s+class="movie-card-format"[^>]*>([^<]+)<\/span>/g)].map(m => m[1]);
            cards.push({ href, title: cardTitle, isCardTv, formats });
          }
        }
      }
    }

    if (cards.length === 0) return [];

    const normSearch = cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
    let matchUrl = null;

    for (const c of cards) {
      const normCard = c.title.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (isTv === c.isCardTv && normCard === normSearch) {
        matchUrl = c.href;
        break;
      }
    }

    // strict exact title only, no fuzzy fallback

    if (!matchUrl) return [];
    if (!matchUrl.startsWith('http')) matchUrl = `https://4khdhub.lol${matchUrl}`;

    const movieRes = await fetch(matchUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(7500)
    });
    if (!movieRes.ok) return [];
    const movieHtml = await movieRes.text();

    const headerRegex = /<div\s+class="download-header[^>]*data-file-id="([^"]+)"[^>]*>([\s\S]*?)<\/div>\s*<svg/g;
    let headerMatch;
    const candidates = [];

    while ((headerMatch = headerRegex.exec(movieHtml)) !== null) {
      const fileId = headerMatch[1];
      const headerContent = headerMatch[2];

      const titleMatch = headerContent.match(/<div\s+class="flex-1[^>]*>([\s\S]*?)<\/div>/);
      const rawTitle = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
      const fullHeaderText = (rawTitle + ' ' + headerContent).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

      if (isTv && season != null) {
        const sMatch = fullHeaderText.match(/S0?(\d+)/i) || fullHeaderText.match(/Season\s*(\d+)/i);
        if (sMatch && parseInt(sMatch[1], 10) !== season) {
          continue;
        }
      }

      const contentIdx = movieHtml.indexOf(`id="content-${fileId}"`);
      if (contentIdx === -1) continue;
      const contentBlock = movieHtml.slice(contentIdx, contentIdx + 2500);

      const hubCloudMatch = contentBlock.match(/<a[^>]+href="([^"]+)"[^>]*>[\s\S]*?HubCloud[\s\S]*?<\/a>/i);
      const fallbackMatch = contentBlock.match(/href="([^"]*(?:greenmotors|hubcloud|hubdrive)[^"]*)"/i);
      const linkUrl = hubCloudMatch ? hubCloudMatch[1] : (fallbackMatch ? fallbackMatch[1] : null);
      if (!linkUrl) continue;

      const cleanContent = contentBlock.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const fullTextWithContent = (fullHeaderText + ' ' + cleanContent);
      const info = parseSourceInfo(fullTextWithContent, 'k4khdhub-direct', linkUrl);
      candidates.push({ fileId, linkUrl, fullHeaderText: fullTextWithContent, info });
    }

    const resolved = await Promise.all(
      candidates.map(async (cand, idx) => {
        let directUrl = null;
        try {
          directUrl = await resolveHubCloud(cand.linkUrl, matchUrl);
        } catch (_) {}

        const finalStreamUrl = directUrl
          ? `/api/play-proxy?url=${encodeURIComponent(directUrl)}&ref=${encodeURIComponent(matchUrl)}&landing=${encodeURIComponent(cand.linkUrl)}`
          : `/api/play-proxy?url=${encodeURIComponent(cand.linkUrl)}&ref=${encodeURIComponent(matchUrl)}`;

        const isDirectFile = !finalStreamUrl.includes('.m3u8');
        return {
          id: `spytube-4kdirect-${idx}`,
          url: finalStreamUrl,
          downloadUrl: directUrl || cand.linkUrl,
          quality: cand.info.quality,
          height: cand.info.height,
          size: cand.info.size,
          format: cand.info.format,
          language: cand.info.language,
          scraperName: '4KHDHub',
          rawLabel: cand.fullHeaderText,
          isHls: !isDirectFile
        };
      })
    );

    return resolved.filter(Boolean);
  } catch (e) {
    console.error('query4KHDHubDirectStreams error:', e);
    return [];
  }
}

// ---- Source ordering -------------------------------------------------------
// Not every family resolves. Some stream hosts refuse a Cloudflare egress, and a
// proxied URL rides on that same egress. Ordering here is static knowledge, no
// per-request probing: it runs once per source while the payload is built, and
// the ordered list is what the edge cache stores for the next hour.
const HOST_GOOD = /catflix|nxstreamhub|fgfdh\.alessiorizzo0127|cloudflarestorage|googleusercontent/i;
const HOST_BAD = /itsnitrox|homechefrecipes/i;
const HOST_IPBOUND = /limtx454mso/i; // master URL embeds extractor IP; browser variant fetch dies
const RANK_BAD = 40;
const RANK_UNKNOWN = 20;
const RANK_PROXIED = 10;

function sourceHost(s) {
  const u = (s && (s.downloadUrl || s.url)) || '';
  if (u.startsWith('/api/')) return '';
  try { return new URL(u).hostname; } catch (_) { return ''; }
}

function sourceRank(s) {
  const u = (s && (s.downloadUrl || s.url)) || '';
  const host = sourceHost(s);
  let rank = 0;
  if (HOST_BAD.test(host) || HOST_BAD.test(u)) rank += RANK_BAD;
  else if (HOST_IPBOUND.test(host)) rank += 25;
  else if (!HOST_GOOD.test(host)) rank += RANK_UNKNOWN;
  if (u.startsWith('/api/play-proxy')) rank += RANK_PROXIED;
  return rank;
}

// ---- In-flight dedupe + short result cache -------------------------------
// v7 gated every extraction request at the relay door: a burst on one
// title ate all slots and the rest got 503 relay busy. Now identical
// requests share one leader job, recent answers serve from a bounded
// cache, and only a cache-miss leader takes a gate slot or faces the
// RSS guard. Streams and downloads share the underlying source list,
// so the key ignores the pathname.
const resultCache = new Map(); // key -> {at, ttl, staleUntil, status, payload}
let resultCacheBytes = 0;
const inflight = new Map(); // key -> Promise<{status, payload}>
const CACHE_MAX_ENTRIES = 32;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX_ENTRY = 1536 * 1024;
const STALE_TTL_MS = 10 * 60 * 1000;
// v8 rejected leaders instantly above 430MB RSS, before any queueing:
// a memory spike turned straight into user-facing 503s. Only reject
// above 460MB after GC and a wait; below that, queue normally.
const RSS_LIMIT = 460 * 1024 * 1024;
let rssOverride = null; // test hook only
function currentRss() {
  if (rssOverride != null) return rssOverride;
  return (typeof process !== 'undefined' && process.memoryUsage) ? process.memoryUsage().rss : 0;
}
async function waitRssOk(maxWaitMs = 20000) {
  const deadline = Date.now() + maxWaitMs;
  let lastGc = 0;
  while (currentRss() > RSS_LIMIT) {
    if (Date.now() - lastGc > 5000) {
      lastGc = Date.now();
      try { global.gc && global.gc(); } catch (_) {}
      if (currentRss() <= RSS_LIMIT) break;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return true;
}

function makeGate(maxActive, maxQueue, waitMs) {
  let active = 0;
  let rejected = 0;
  const queue = [];
  function makeRelease() {
    let done = false;
    return function release() {
      if (done) return;
      done = true;
      const next = queue.shift();
      if (next) { clearTimeout(next.timer); next.resolve(makeRelease()); }
      else active--;
    };
  }
  const acquire = function () {
    if (active < maxActive) { active++; return Promise.resolve(makeRelease()); }
    if (queue.length >= maxQueue) { rejected++; return Promise.resolve(null); }
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        rejected++;
        resolve(null);
      }, waitMs);
      entry.timer.unref?.();
      queue.push(entry);
    });
  };
  acquire.stats = () => ({ active, queued: queue.length, maxActive, maxQueue, rejected });
  return acquire;
}
// 4 leaders, 40 queued, wait up to 85s (edge worker timeout is 90s):
// a burst queues instead of 503ing; stale cache (below) answers known
// titles instantly, so the queue only holds genuinely new titles.
const extractGate = makeGate(4, 40, 85000);
const resolveGate = makeGate(6, 24, 60000);

function cacheDrop(key) {
  const hit = resultCache.get(key);
  if (hit) { resultCache.delete(key); resultCacheBytes -= hit.payload.length; }
}
function cacheGet(key) { // fresh only
  const hit = resultCache.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.at;
  if (age > hit.staleUntil - hit.at) { cacheDrop(key); return null; }
  if (age > hit.ttl) return null; // stale: kept for stale-while-revalidate
  resultCache.delete(key); // LRU refresh
  resultCache.set(key, hit);
  return hit;
}
function cacheGetStale(key) { // any entry inside the 10min stale window
  const hit = resultCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.staleUntil) { cacheDrop(key); return null; }
  return hit;
}
function cachePut(key, status, payload) {
  if (status !== 200 || payload.length > CACHE_MAX_ENTRY) return;
  let partial = false;
  try { partial = !!JSON.parse(payload).partial; } catch (_) { return; }
  cacheDrop(key);
  const now = Date.now();
  // Partial lists are missing late providers: fresh only long enough
  // to absorb a burst. Both stay servable stale for 10 minutes so an
  // overload answers with the last good list, never a 503.
  resultCache.set(key, {
    at: now, ttl: partial ? 45000 : 90000,
    staleUntil: now + STALE_TTL_MS, status, payload,
  });
  resultCacheBytes += payload.length;
  while (resultCache.size > CACHE_MAX_ENTRIES || resultCacheBytes > CACHE_MAX_BYTES) {
    cacheDrop(resultCache.keys().next().value);
  }
}
const busyResult = () => ({ status: 503, payload: JSON.stringify({ error: 'relay busy, retry' }) });

function startLeader(key, leaderFn) {
  let job = inflight.get(key);
  if (job) return job;
  job = (async () => {
    const release = await extractGate();
    if (!release) return busyResult();
    try {
      if (!(await waitRssOk())) return busyResult();
      const out = await leaderFn();
      cachePut(key, out.status, out.payload);
      return out;
    } finally { release(); }
  })();
  inflight.set(key, job);
  job.then(() => inflight.delete(key), () => inflight.delete(key));
  return job;
}

// leaderFn returns {status, payload}. Fresh hit: instant. Stale hit:
// answer stale instantly and refresh in the background (single-flight).
// No cache: deduped leader queues on the gate. A 503 only reaches the
// user when there is no stale entry at all and the gate/RSS wait fails.
async function withDedupeCache(key, leaderFn) {
  const hit = cacheGet(key);
  if (hit) return { status: hit.status, payload: hit.payload, cache: 'HIT' };
  const stale = cacheGetStale(key);
  if (stale) {
    startLeader(key, leaderFn); // background refresh, result lands in cache
    return { status: stale.status, payload: stale.payload, cache: 'STALE' };
  }
  const out = await startLeader(key, leaderFn);
  if (out.status === 503) {
    const late = cacheGetStale(key); // a refresh may have landed meanwhile
    if (late) return { status: late.status, payload: late.payload, cache: 'STALE' };
  }
  return { ...out, cache: 'SHARED' };
}
export function extractionMetrics() {
  const now = Date.now();
  let stale = 0;
  for (const v of resultCache.values()) if (now - v.at > v.ttl) stale++;
  return {
    extract: extractGate.stats(),
    resolve: resolveGate.stats(),
    search: {
      dramachi: { active: searchGates.dramachi.a, queued: searchGates.dramachi.q.length },
      torrent: { active: searchGates.torrent.a, queued: searchGates.torrent.q.length },
    },
    cache: { entries: resultCache.size, stale, bytes: resultCacheBytes, inflight: inflight.size },
    rssMB: Math.round(currentRss() / 1048576),
    heapMB: (typeof process !== 'undefined' && process.memoryUsage)
      ? Math.round(process.memoryUsage().heapUsed / 1048576) : 0,
  };
}
export const __test = {
  makeGate, withDedupeCache, resultCache, inflight, cachePut, cacheGetStale,
  extractGate, waitRssOk,
  setRss: (v) => { rssOverride = v; },
  reset: () => { resultCache.clear(); resultCacheBytes = 0; inflight.clear(); rssOverride = null; },
};

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const tmdbId = url.searchParams.get('tmdbId');
  if (request.method !== 'GET' || !tmdbId) return onRequestInner(context);
  const params = [...url.searchParams.entries()]
    .filter(([k]) => !['_', 'cb', 't'].includes(k))
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const key = params.map(([k, v]) => k + '=' + v).join('&');
  const out = await withDedupeCache(key, async () => {
    const res = await onRequestInner(context);
    return { status: res.status, payload: await res.text() };
  });
  return new Response(out.payload, {
    status: out.status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-SPYTube-Cache': out.cache,
      ...(out.status === 503 ? { 'Retry-After': '5' } : {}),
    },
  });
}

async function onRequestInner(context) {
  const { request } = context;
  const url = new URL(request.url);

  // Edge cache: extraction takes ~7s of scraper work; a cached answer is ~0.1s.
  // Keyed by the full query string (tmdbId/type/season/episode/lang/title). 1 hour TTL.
  let cache = null;
  let cacheKey = null;
  if (request.method === 'GET' && typeof caches !== 'undefined' && caches.default) {
    try {
      cache = caches.default;
      cacheKey = new Request(url.toString(), { method: 'GET' });
      const hit = await cache.match(cacheKey);
      if (hit) {
        const h = new Headers(hit.headers);
        // Edge cache keeps the work; the browser must not keep a list of
        // expiring signed URLs, so strip the freshness on the way out.
        h.set('Cache-Control', 'no-store');
        h.set('X-SPYTube-Cache', 'HIT');
        return new Response(hit.body, { status: hit.status, headers: h });
      }
    } catch (_) { cache = null; cacheKey = null; }
  }

  const tmdbId = url.searchParams.get('tmdbId');
  let title = url.searchParams.get('title') || '';
  let year = url.searchParams.get('year') || null;
  let imdbId = url.searchParams.get('imdbId') || url.searchParams.get('imdb_id') || null;
    // Year must be known even when the frontend sends a title: without
  // it torrent search matched sequels (Deadpool rows were Deadpool 2 /
  // Deadpool & Wolverine) and Dramachi/MovieBox year filters were off.
  const tmdbKey = (typeof process !== 'undefined' && process.env && process.env.TMDB_API_KEY) || '';
  if (tmdbId && tmdbKey && (!title || !year || !imdbId)) {
    try {
      const t = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
      const r = await fetch(`https://api.themoviedb.org/3/${t}/${tmdbId}?api_key=${encodeURIComponent(tmdbKey)}&append_to_response=external_ids`, { headers: { 'User-Agent': USER_AGENT } });
      if (r.ok) { const d = await r.json(); title = title || d.title || d.name || ''; year = year || String(d.release_date || d.first_air_date || '').slice(0,4) || null; imdbId = imdbId || (d.external_ids && d.external_ids.imdb_id) || d.imdb_id || null; }
    } catch (_) {}
  }
  const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
  const season = url.searchParams.get('season') ? parseInt(url.searchParams.get('season'), 10) : null;
  const episode = url.searchParams.get('episode') ? parseInt(url.searchParams.get('episode'), 10) : null;
  const lang = url.searchParams.get('lang') || 'hi';
  const wantFull = url.searchParams.get('full') === '1';

  if (!tmdbId) {
    return new Response(JSON.stringify({ error: 'Missing tmdbId' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
    });
  }

  const embedUrl = type === 'tv'
    ? `https://nxsha.space/embed/tv/${tmdbId}/${season || 1}/${episode || 1}?lang=${lang}`
    : `https://nxsha.space/embed/movie/${tmdbId}?lang=${lang}`;

  // Start scraper queries in parallel including 4KHDHub direct releases
  const nxPromise = nxAllSources(tmdbId, type === 'tv', season || 1, episode || 1, wantFull)
    .then((list) => ({ sources: list }))
    .catch(() => ({ sources: [] }));
  const scraperPromises = [nxPromise];
  const subPromise = fetchSubtitles(tmdbId, type === 'tv', season || 1, episode || 1, imdbId);
  // MovieBox (the app's primary provider) runs alongside the nxsha scrapers and
  // is merged into the same slot the direct-4K results use. Resolver only: the
  // phone fetches the media itself, so a datacenter block on their CDN is moot.
  const MB_ENABLED = true; // play v2 crypto session, verified live
  const mbPromise = (MB_ENABLED && title)
    ? Promise.race([
        movieboxSources({ title, isTv: type === 'tv', season: season || 1, episode: episode || 1, year })
          .catch(() => []),
        new Promise(resolve => setTimeout(() => resolve([]), 12000))
      ])
    : Promise.resolve([]);

  // Unbundled: MovieBox and 4KHDHub tracked separately. Bundling them in
  // one Promise.all meant neither appeared until both finished, and the
  // early Hindi answer always discarded both (2026-12-26 audit).
  const d4kPromise = title
    ? Promise.race([
        query4KHDHubDirectStreams(title, type === 'tv', season || 1, episode || 1).catch(() => []),
        new Promise(resolve => setTimeout(() => resolve([]), 10000))
      ])
    : Promise.resolve([]);
  const race10 = (p, ms = 10000) => Promise.race([p.catch(() => []), new Promise(resolve => setTimeout(() => resolve([]), ms))]);
  // Gate queue wait eats the 45s race under load: Dramachi finished rows
  // after the race expired and they were discarded (2026-12-26). Cache the
  // gated search promise per title so a late finish serves the next request.
  const cachedSearch = (kind, fn) => {
    const key = [kind, title, type, season || 1, episode || 1, year || ''].join('|');
    let hit = searchCache.get(key);
    if (!hit || Date.now() - hit.at > 600000) {
      hit = { at: Date.now(), p: withSearchGate(fn, kind).catch(() => []) };
      searchCache.set(key, hit);
      hit.p.then(v => { if (!v || !v.length) searchCache.delete(key); });
      if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
    }
    return hit.p;
  };
  const dramachiPromise = title ? race10(cachedSearch('dramachi', () => dramachiSources({ title, isTv: type === 'tv', season: season || 1, episode: episode || 1, year })), 45000) : Promise.resolve([]);
  const stremioPromise = title ? race10(stremioSources({ title, isTv: type === 'tv', season: season || 1, episode: episode || 1, year, imdbId })) : Promise.resolve([]);
  const torrentPromise = title ? race10(cachedSearch('torrent', () => torrentSources({ title, isTv: type === 'tv', season: season || 1, episode: episode || 1, year })), 45000) : Promise.resolve([]);
  const directParts = [mbPromise, d4kPromise, dramachiPromise, stremioPromise, torrentPromise];
  const direct4kPromise = Promise.all(directParts)
    .then((parts) => parts.flatMap(p => Array.isArray(p) ? p : []));

  // Fast path: answer after at most 4.5s with whatever has arrived; the full
  // result keeps computing in the background and replaces the cache entry.
  const track = (p) => { p.then(v => { p.__done = 1; p.__v = v; }, () => { p.__done = 1; p.__v = null; }); return p; };
  scraperPromises.forEach(track); track(subPromise); track(direct4kPromise); directParts.forEach(track);
  const fullResults = Promise.all([Promise.allSettled(scraperPromises), subPromise.catch(() => []), direct4kPromise.catch(() => [])]);
  // Fast start: MovieBox/4KHDHub direct rows must not gate a playable Hindi
  // HLS primary. Answer as soon as one is in hand (plus a short grace for
  // direct rows), hard cap 4.5s when anything playable arrived, 12s if not.
  const waitStart = Date.now();
  let partial = false;
  while (true) {
    const nxDone = scraperPromises.every((p) => p.__done);
    const directDone = !!direct4kPromise.__done;
    const nxSources = scraperPromises.flatMap((p) => (p.__done && p.__v && p.__v.sources) || []);
    // A height-0 Hindi row on an unknown host (limtx) can hang the player;
    // only a known-height Hindi HLS counts as playable for the early answer.
    const playable = nxSources.some((x) => x.isHls && /hindi/i.test(x.language || '') && x.height > 0 && !/fgfdh\.alessiorizzo0127|itsnitrox|limtx|tiktokcdn/i.test(x.downloadUrl || x.url || ''))
      || (nxDone && directDone && Array.isArray(direct4kPromise.__v) && direct4kPromise.__v.length > 0)
      ;
    const anyHindi = nxSources.some((x) => x.isHls && /hindi/i.test(x.language || ''));
    const elapsed = Date.now() - waitStart;
    if (nxDone && directDone) break;
    if (wantFull && elapsed < 50000) { await new Promise((r) => setTimeout(r, 90)); continue; }
    if (playable && nxDone && elapsed > 1400) { partial = !directDone; break; }
    if (playable && elapsed > 6500) { partial = true; break; }
    if (!playable && anyHindi && elapsed > 9500) { partial = true; break; }
    if (!playable && elapsed > 12000) { partial = true; break; }
    await new Promise((r) => setTimeout(r, 90));
  }

  const pick = () => [
    scraperPromises.map(p => p.__done ? { status: 'fulfilled', value: p.__v } : { status: 'rejected', reason: 'deadline' }),
    (subPromise.__done && Array.isArray(subPromise.__v)) ? subPromise.__v : [],
    directParts.flatMap(p => (p.__done && Array.isArray(p.__v)) ? p.__v : [])
  ];
  let [results, stremioSubs, direct4kResults] = pick();
  try { console.log(new Date().toISOString(), 'providers tmdb=' + tmdbId, 'nx=' + ((results[0] && results[0].value && results[0].value.sources) || []).length, 'moviebox=' + ((mbPromise.__v || []).length) + (mbPromise.__done ? '' : '(pending)'), '4khdhub=' + ((d4kPromise.__v || []).length) + (d4kPromise.__done ? '' : '(pending)'), 'dramachi=' + ((dramachiPromise.__v || []).length) + (dramachiPromise.__done ? '' : '(pending)'), 'stremio=' + ((stremioPromise.__v || []).length) + (stremioPromise.__done ? '' : '(pending)'), 'torrent=' + ((torrentPromise.__v || []).length) + (torrentPromise.__done ? '' : '(pending)'), 'partial=' + partial, 'full=' + wantFull); } catch (_) {}
  const arrived = results.some((r) => r.status === 'fulfilled' && r.value && r.value.sources && r.value.sources.length)
    || (Array.isArray(direct4kResults) && direct4kResults.length > 0);
  if (!arrived) {
    const full = await Promise.race([fullResults, new Promise((r) => setTimeout(() => r(null), 15000))]);
    if (full) { results = full[0]; stremioSubs = Array.isArray(full[1]) ? full[1] : []; direct4kResults = Array.isArray(full[2]) ? full[2] : []; }
  }

  function buildPayload(results, stremioSubs, direct4kResults) {
  const allSources = [];
  const allSubtitles = [...stremioSubs];

  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) {
      if (r.value.sources) allSources.push(...r.value.sources);
      if (r.value.subtitles) allSubtitles.push(...r.value.subtitles);
    }
  }

  if (Array.isArray(direct4kResults) && direct4kResults.length > 0) {
    allSources.push(...direct4kResults);
  }

  // Prefer Cloudflare R2 and Google Video Downloads before Workers prior to deduplication
  allSources.sort((a, b) => {
    const aFast = /cloudflarestorage|googleusercontent/i.test(a.downloadUrl || a.url);
    const bFast = /cloudflarestorage|googleusercontent/i.test(b.downloadUrl || b.url);
    if (aFast && !bFast) return -1;
    if (!aFast && bFast) return 1;
    return 0;
  });

  // Deduplicate sources by canonical key
  const uniqueSources = [];
  const seenKeys = new Set();
  for (const s of allSources) {
    let key = s.url;
    if (s.scraperName && ['4KHDHub','HDHub4U','Stremio'].includes(s.scraperName) && s.size && /\b\d+(?:\.\d+)?\s*(?:GB|MB)\b/i.test(s.size)) {
      key = `spytube-direct:${s.height}:${s.size}:${s.language}`;
    } else if (s.url.startsWith('/api/play-proxy')) {
      try {
        const inner = new URL('https://spytube.in' + s.url).searchParams.get('url');
        key = inner ? inner.split('?')[0] : s.url;
      } catch {
        key = s.url;
      }
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueSources.push(s);
    }
  }

  // Size parser helper
  const parseSizeMB = (sz) => {
    if (!sz) return 0;
    const m = sz.match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    return m[2].toUpperCase() === 'GB' ? val * 1024 : val;
  };

  // Group sources by Fast HLS vs Direct Streams
  const fastHlsStreams = uniqueSources.filter(s => s.isHls);
  const directFileStreams = uniqueSources.filter(s => !s.isHls);

  // 1. Sort Fast HLS Streams (Hindi first, then highest resolution, then size)
  fastHlsStreams.sort((a, b) => {
    const aHindi = /hindi/i.test(a.language || '') || /hindi|hin/i.test(a.rawLabel || '');
    const bHindi = /hindi/i.test(b.language || '') || /hindi|hin/i.test(b.rawLabel || '');
    if (aHindi && !bHindi) return -1;
    if (!aHindi && bHindi) return 1;
    const rDiff = sourceRank(a) - sourceRank(b);
    if (rDiff !== 0) return rDiff;
    const pref = (x) => x.height===720?0:x.height===480?1:x.height===1080?2:3;
    if (aHindi && bHindi && pref(a)!==pref(b)) return pref(a)-pref(b);
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    return parseSizeMB(b.size) - parseSizeMB(a.size);
  });

  // 2. Sort Direct Streams (4K > 1080p > 720p): Hindi first, then Cloudflare R2 / Google Direct preferred over Workers, then highest resolution, then size
  directFileStreams.sort((a, b) => {
    const aHindi = /hindi/i.test(a.language || '') || /hindi|hin/i.test(a.rawLabel || '');
    const bHindi = /hindi/i.test(b.language || '') || /hindi|hin/i.test(b.rawLabel || '');
    if (aHindi && !bHindi) return -1;
    if (!aHindi && bHindi) return 1;
    const langPref = (x) => /original|english/i.test(x.language || '') ? 0 : 1;
    if (langPref(a) !== langPref(b)) return langPref(a) - langPref(b);
    const contPref = (x) => /mkv/i.test(x.format || '') || /\.mkv(\?|&|$)/i.test(decodeURIComponent(x.downloadUrl || x.url || '')) ? 1 : (/mpd|dash/i.test(x.format || '') ? 2 : 0);
    if (contPref(a) !== contPref(b)) return contPref(a) - contPref(b);
    const rDiff = sourceRank(a) - sourceRank(b);
    if (rDiff !== 0) return rDiff;
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    const aFastEdge = /cloudflarestorage|googleusercontent/i.test(a.downloadUrl || a.url);
    const bFastEdge = /cloudflarestorage|googleusercontent/i.test(b.downloadUrl || b.url);
    if (aFastEdge && !bFastEdge) return -1;
    if (!aFastEdge && bFastEdge) return 1;
    return parseSizeMB(b.size) - parseSizeMB(a.size);
  });

  // Keep current fast server as primarySource so initial stream starts instantly in <1s.
  // Directly append 4K & 1080p download streams right after it so they are listed in Quality Picker!
  // Hindi fallback must stay Hindi: all Hindi HLS contiguous first, then
  // Hindi direct, then other HLS, then other direct. Old order put every
  // direct row between Hindi 720 and Hindi 480, so player fallback walked
  // English/Auto before the Hindi alternate (Dune 2026-12-24 21:14 IST).
  const isHindi = (s) => /hindi/i.test(s.language || '') || /hindi|hin/i.test(s.rawLabel || '');
  const candidateSources = [
    ...fastHlsStreams.filter(isHindi),
    ...directFileStreams.filter(isHindi),
    ...fastHlsStreams.filter((s) => !isHindi(s)),
    ...directFileStreams.filter((s) => !isHindi(s)),
  ];

  // Deduplicate subtitles by URL
  const uniqueSubs = [];
  const seenSubs = new Set();
  for (const sub of allSubtitles) {
    if (!seenSubs.has(sub.url)) {
      seenSubs.add(sub.url);
      uniqueSubs.push(sub);
    }
  }

  // Known-bad hosts stay in the list, behind everything that might work.
  const liveSources = candidateSources.filter(s => !isDeadRow(s));
  const orderedSources = liveSources
    .filter(s => sourceRank(s) < RANK_BAD)
    .concat(liveSources.filter(s => sourceRank(s) >= RANK_BAD));

  try { const c = {}; for (const s of orderedSources) c[s.scraperName] = (c[s.scraperName] || 0) + 1; console.log(new Date().toISOString(), 'built sources', JSON.stringify(c)); } catch (_) {}
  const payload = JSON.stringify({
    success: orderedSources.length > 0,
    partial: !!partial,
    server: 'SPYTube',
    primarySource: orderedSources[0] || null,
    sources: orderedSources,
    subtitles: uniqueSubs
  });
    return { payload, count: orderedSources.length };
  }


  let built = buildPayload(results, stremioSubs, direct4kResults);
  if (built.count === 0) {
    // One extraction miss must not end the player: retry NxSha once fresh
    // (module rotation / transient sealed-call failure) before 503.
    try {
      const retry = await nxAllSources(tmdbId, type === 'tv', season || 1, episode || 1);
      if (retry.length) built = buildPayload([{ status: 'fulfilled', value: { sources: retry } }], stremioSubs, direct4kResults);
    } catch (_) {}
  }

  if (cache && cacheKey) {
    if (built.count > 0) {
      try {
        const cacheHeaders = new Headers({
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=3600'
        });
        context.waitUntil(cache.put(cacheKey, new Response(built.payload, { status: 200, headers: cacheHeaders })));
      } catch (_) {}
    }
    // Replace the cache entry with the complete source list once every scraper finishes.
    context.waitUntil(fullResults.then(([fRes, fSubs, fDirect]) => {
      try {
        const full = buildPayload(
          fRes,
          Array.isArray(fSubs) ? fSubs : [],
          Array.isArray(fDirect) ? fDirect : []
        );
        if (full.count > 0) {
          const h = new Headers({
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=3600'
          });
          return cache.put(cacheKey, new Response(full.payload, { status: 200, headers: h }));
        }
      } catch (_) {}
    }).catch(() => {}));
  }

  return new Response(built.payload, {
    status: built.count > 0 ? 200 : 503,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-SPYTube-Cache': 'MISS'
    }
  });
}

const extractionDefault = {
  async fetch(request, env, ctx) {
    const context = {
      request,
      env,
      waitUntil: (p) => { try { ctx.waitUntil(p); } catch (_) {} },
      next: async () => new Response('Not found', { status: 404 })
    };
    let res = await onRequest(context);
    if (new URL(request.url).pathname === '/api/downloads' && res.ok) {
      const j = await res.clone().json().catch(() => null);
      if (j && Array.isArray(j.sources)) {
        const sizeMB = (sz) => { const m = String(sz || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i); return m ? parseFloat(m[1]) * (m[2].toUpperCase() === 'GB' ? 1024 : 1) : 0; };
        const downloads = j.sources.filter((x) => !x.isHls).sort((a, b) => {
          const ah = /hindi/i.test(a.language || '') || /hindi/i.test(a.rawLabel || '');
          const bh = /hindi/i.test(b.language || '') || /hindi/i.test(b.rawLabel || '');
          if (ah !== bh) return ah ? -1 : 1;
          return (b.height || 0) - (a.height || 0) || sizeMB(b.size) - sizeMB(a.size);
        }).map((x, i) => ({
          id: 'dl-' + i, url: x.url, streamUrl: x.url, downloadUrl: x.downloadUrl || x.url,
          quality: x.quality, height: x.height, size: x.size, format: x.format,
          description: [x.format, x.language].filter(Boolean).join(' \u2022 '),
          language: x.language, source: x.scraperName, rawLabel: x.rawLabel,
        }));
        res = new Response(JSON.stringify({ success: downloads.length > 0, server: 'SPYTube', downloads }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
      }
    }
    const headers = new Headers(res.headers);
    headers.set('x-spy-worker', 'streams-v9');
    return new Response(res.body, { status: res.status, headers });
  }
};
export default extractionDefault;

// Node adapter (Render relay.mjs): streams/downloads/resolve/health.
export async function extractionHandler(req, res) {
  const u = new URL(req.url, 'https://spytube.in');
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (u.pathname === '/health') return json(200, { ok: true, relay: 'spytube-external', v: 9, extraction: true, metrics: extractionMetrics() });
  if (u.pathname === '/api/resolve') {
    const landing = u.searchParams.get('url') || '';
    if (!landing) return json(400, { error: 'missing url' });
    const release = await resolveGate();
    if (!release) { res.setHeader('Retry-After', '5'); return json(503, { error: 'relay busy, retry' }); }
    try {
      const directUrl = await resolveLandingUrl(landing, u.searchParams.get('ref') || '');
      return directUrl ? json(200, { directUrl }) : json(502, { error: 'resolve failed' });
    } finally { release(); }
  }
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const request = new Request(`${proto}://${req.headers.host || 'spytube.in'}${req.url}`, { method: req.method, headers: req.headers });
  const response = await extractionDefault.fetch(request, {}, { waitUntil: () => {} });
  const headers = Object.fromEntries(response.headers);
  headers['x-spy-relay'] = 'render-extraction';
  res.writeHead(response.status, headers);
  if (!response.body || req.method === 'HEAD') return res.end();
  for await (const chunk of response.body) { if (!res.write(chunk)) await new Promise(r => res.once('drain', r)); }
  res.end();
}
