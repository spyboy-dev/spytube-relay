// SPYTube MovieBox mint-only endpoint for Vercel.
//
// Mint only: this runs the MovieBox h5 guest-token -> search ->
// play-v2 (ECDH/HKDF/AES-GCM) extraction on Deno egress and returns
// rows JSON with direct CDN URLs. No video bytes pass through here;
// the visitor plays/downloads the CDN URL direct. That keeps Deno
// bandwidth at JSON size even though the CDN file is hundreds of MB.
//
// Why not browser/Cloudflare: the play session returns
// 403 SITE_MISMATCH for a spytube.in Origin/Referer and browsers
// cannot forge those headers; Cloudflare egress gets 429 on
// home/session. A non-Cloudflare server egress can send the
// moviebox.ph Origin/Referer the session requires.
//
// Deploy: Vercel playground/GitHub with this file as entrypoint.
// No env vars, no permissions beyond net (Vercel default).
//
// API:
//   GET /health
//   GET /moviebox?title=Deadpool%20%26%20Wolverine&year=2024&type=movie
//   GET /moviebox?title=Squid%20Game&year=2021&type=tv&season=1&episode=1
//   &fresh=1 bypasses the 5-minute rows cache (download click re-mint)
//   &debug=1 adds step diagnostics to the JSON
//
// Response: { ok, rows: [{ id, url, streamUrl, downloadUrl, quality,
//   height, size, sizeBytes, format, language, source, provider,
//   scraperName, rawLabel, isHls, browserDirect }] }
// Hindi rows first, then height descending. True MovieBox chip.

const MB_BASE = "https://h5-api.aoneroom.com/wefeed-h5api-bff";
const MB_HOST = "moviebox.ph";
const MB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

const ALLOWED_ORIGINS = new Set([
  "https://spytube.in",
  "https://www.spytube.in",
]);

function corsHeaders(req) {
  const origin = req.headers.get("origin") || "";
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://spytube.in";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(req),
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "x-spy-relay": "vercel-moviebox-mint",
    },
  });
}

// ---- MovieBox session state (per isolate) ----
let mbToken = null;
let mbTokenAt = 0;
let mbPlaySession = null;
const rowCache = new Map(); // key -> { rows, exp }
const inflight = new Map(); // key -> Promise<rows>

function mbHeaders(referer, token) {
  const h = {
    "User-Agent": MB_UA,
    "Referer": referer,
    "Origin": "https://moviebox.ph",
    "X-Client-Info": '{"timezone":"Asia/Kolkata"}',
    "X-Request-Lang": "en",
    "Accept": "application/json",
  };
  if (token) h["Authorization"] = "Bearer " + token;
  return h;
}

function tokenFromResponse(res) {
  try {
    const t = JSON.parse(res.headers.get("x-user") || "").token;
    if (t) {
      mbToken = t;
      mbTokenAt = Date.now();
    }
  } catch (_) { /* no token header */ }
}

async function mbHome(debug) {
  const res = await fetch(`${MB_BASE}/home?host=${MB_HOST}`, {
    headers: mbHeaders("https://moviebox.ph/", null),
    signal: AbortSignal.timeout(12000),
  });
  tokenFromResponse(res);
  try { await res.text(); } catch (_) { /* ignore */ }
  debug.push(`home status=${res.status} token=${Boolean(mbToken)}`);
  return mbToken;
}

async function mbEnsureToken(force, debug) {
  if (!force && mbToken && Date.now() - mbTokenAt < 30 * 60 * 1000) {
    return mbToken;
  }
  return mbHome(debug);
}

async function mbRequest(method, path, body, debug) {
  let token = await mbEnsureToken(false, debug);
  if (!token) return null;
  const attempt = (t) => {
    const o = {
      method,
      headers: mbHeaders("https://moviebox.ph/", t),
      signal: AbortSignal.timeout(12000),
    };
    if (method === "POST") {
      o.headers["Content-Type"] = "application/json";
      o.body = body || "{}";
    }
    return fetch(MB_BASE + path, o);
  };
  let res = await attempt(token);
  tokenFromResponse(res);
  if (!res.ok) {
    debug.push(`request ${path.split("?")[0]} status=${res.status} retry-fresh`);
    token = await mbEnsureToken(true, debug);
    if (!token) return null;
    res = await attempt(token);
    tokenFromResponse(res);
    if (!res.ok) {
      debug.push(`request ${path.split("?")[0]} status=${res.status} failed`);
      return null;
    }
  }
  try { return await res.json(); } catch (_) { return null; }
}

function mbNorm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function mbB64u(buf) {
  const b = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < b.length; i += 32768) {
    out += String.fromCharCode(...b.subarray(i, i + 32768));
  }
  return btoa(out).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function mbUnB64u(str) {
  const t = String(str).replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(t + "=".repeat((4 - t.length % 4) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function mbPlaySessionGet(debug) {
  if (mbPlaySession && mbPlaySession.expiresAt * 1000 > Date.now() + 10000) {
    return mbPlaySession;
  }
  const token = await mbEnsureToken(false, debug);
  if (!token) return null;
  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const pub = mbB64u(await crypto.subtle.exportKey("raw", kp.publicKey));
  const res = await fetch(MB_BASE + "/play/crypto/session", {
    method: "POST",
    headers: { ...mbHeaders("https://moviebox.ph/", token), "Content-Type": "application/json" },
    body: JSON.stringify({ v: 1, client_public_key: pub }),
    signal: AbortSignal.timeout(12000),
  });
  tokenFromResponse(res);
  const j = await res.json().catch(() => null);
  const f = j && j.crypto;
  debug.push(`play-session status=${res.status} ok=${Boolean(f && f.status === "ok")}`);
  if (!f || f.status !== "ok") return null;
  const site = f.site || MB_HOST;
  const salt = mbUnB64u(f.salt);
  const serverPub = await crypto.subtle.importKey(
    "raw",
    mbUnB64u(f.server_public_key),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: serverPub },
    kp.privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const info = (a) => new TextEncoder().encode(JSON.stringify(a));
  const aes = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: info(["wefeed-play", 1, f.kid, site]) },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const signKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: info(["wefeed-play-sign", 1, f.kid, site]) },
    hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  mbPlaySession = { kid: f.kid, site, aes, signKey, expiresAt: Number(f.expires_at) || 0 };
  return mbPlaySession;
}

function mbCanon(url, kid, reqId, ts) {
  const enc = new TextEncoder();
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false);
    return b;
  };
  const bf = (v) => {
    const t = enc.encode(String(v));
    const o = new Uint8Array(4 + t.length);
    o.set(u32(t.length));
    o.set(t, 4);
    return o;
  };
  const pairs = [...url.searchParams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const parts = [
    enc.encode("wefeed-play-sign-v1"),
    u32(pairs.length),
    ...pairs.flatMap(([k, v]) => [bf(k), bf(v)]),
    bf(kid),
    bf(reqId),
    bf("1"),
    bf(ts),
  ];
  const o = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let c = 0;
  for (const x of parts) {
    o.set(x, c);
    c += x.length;
  }
  return o;
}

// Static proven fingerprint profile. Only the page URL is real:
// a placeholder URL yields hasResource=false, and a real browser
// canvas/GPU profile also returned no resource (2026-12-29).
const MB_FINGERPRINT = (pageUrl) =>
  mbB64u(new TextEncoder().encode(JSON.stringify({
    v: 1,
    d: {
      c: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", true],
      g: [
        "Google Inc. (NVIDIA)",
        "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      ],
      h: 8,
      m: 8,
      s: [1920, 1080],
      t: "Asia/Kolkata",
      l: ["en-IN", "en"],
      a: {
        b: [["Chromium", "148"], ["Google Chrome", "148"], ["Not.A/Brand", "99"]],
        m: false,
        p: "Windows",
        a: "x86",
        t: "64",
        o: "",
        pv: "15.0.0",
      },
      p: "Win32",
      w: false,
    },
    url: pageUrl,
    pId: "",
  })));

async function mbPlayV2(sub, season, episode, debug) {
  const sess = await mbPlaySessionGet(debug);
  const token = await mbEnsureToken(false, debug);
  if (!sess || !token) return null;
  const url = new URL(MB_BASE + "/subject/play/v2");
  url.search = new URLSearchParams({
    subjectId: sub.id,
    se: String(season),
    ep: String(episode),
    detailPath: sub.detailPath,
    host: MB_HOST,
  }).toString();
  const reqId = mbB64u(crypto.getRandomValues(new Uint8Array(16)));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = mbB64u(
    await crypto.subtle.sign("HMAC", sess.signKey, mbCanon(url, sess.kid, reqId, ts)),
  );
  const pageUrl =
    `https://moviebox.ph/spa/videoPlayPage/movies/${sub.detailPath}?id=${sub.id}&type=/movie/detail&detailSe=${season}&detailEp=${episode}&lang=en`;
  const res = await fetch(url, {
    headers: {
      ...mbHeaders(pageUrl, token),
      "X-Play-Key-Id": sess.kid,
      "X-Play-Request-Id": reqId,
      "X-Play-Sign-Version": "1",
      "X-Play-Timestamp": ts,
      "X-Play-Signature": sig,
      "X-Play-Fingerprint": MB_FINGERPRINT(pageUrl),
    },
    signal: AbortSignal.timeout(12000),
  });
  tokenFromResponse(res);
  const j = await res.json().catch(() => null);
  debug.push(`play-v2 status=${res.status} code=${j && j.code} subject="${sub.title}"`);
  if (!j || j.code !== 0 || !j.data || !j.data.ciphertext) {
    mbPlaySession = null;
    return null;
  }
  const pt = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: mbUnB64u(j.data.iv),
      additionalData: new TextEncoder().encode(
        JSON.stringify([1, sess.kid, sess.site, reqId]),
      ),
      tagLength: 128,
    },
    sess.aes,
    mbUnB64u(j.data.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(pt));
}

function mbLanguageOf(title) {
  const hay = String(title || "").toLowerCase();
  for (const lang of ["hindi", "tamil", "telugu", "kannada", "malayalam", "bengali", "english"]) {
    if (hay.includes(lang)) return lang[0].toUpperCase() + lang.slice(1);
  }
  return "English";
}

function mbCleanTitle(raw) {
  let t = String(raw || "").trim();
  const seasonMatch = t.match(/\sS(\d{1,2})$/i);
  const seasonNum = seasonMatch ? Number(seasonMatch[1]) : null;
  if (seasonMatch) t = t.slice(0, seasonMatch.index).trim();
  const bracket = t.indexOf("[");
  if (bracket > 0) t = t.slice(0, bracket).trim();
  return { clean: t, seasonNum };
}

function mbPick(subjects, title, isTv, year, season) {
  const want = mbNorm(mbCleanTitle(title).clean);
  const wantYear = year ? String(year) : null;
  return subjects
    .filter((s) => s.isSeries === isTv)
    .map((s) => ({ s, ...mbCleanTitle(s.title) }))
    .filter(({ clean }) => mbNorm(clean) === want)
    // TV subjects are per-season ("Squid Game [Hindi] S1"): only the
    // requested season subject, or a season-less subject, may play.
    .filter(({ seasonNum }) => !isTv || seasonNum === null || seasonNum === Number(season))
    // Movies: exact year. TV season subjects carry the season year,
    // which differs from the show year after S1, so year only ranks.
    .filter(({ s }) => isTv || !wantYear || !s.year || s.year === wantYear)
    .sort((a, b) =>
      (mbLanguageOf(b.s.title) === "Hindi") - (mbLanguageOf(a.s.title) === "Hindi") ||
      (b.seasonNum !== null) - (a.seasonNum !== null) ||
      (wantYear && b.s.year === wantYear) - (wantYear && a.s.year === wantYear)
    )
    .map(({ s }) => s)
    .slice(0, 3);
}

function mbResolution(st) {
  const raw = st.resolutions ?? st.resolution ?? st.height;
  const vals = Array.isArray(raw)
    ? raw.map(Number)
    : String(raw == null ? "" : raw).split(/[\s,\[\]]+/).map(Number);
  const max = Math.max(...vals.filter((n) => Number.isFinite(n) && n > 0), 0);
  return max || 1080;
}

function fmtSize(size) {
  if (!size) return "";
  return size >= 1e9
    ? (size / 1e9).toFixed(2) + " GB"
    : Math.round(size / 1e6) + " MB";
}

async function extractRows({ title, year, isTv, season, episode }, debug) {
  const base = String(title).replace(/\s*\(\d{4}\)\s*/g, "").trim() || String(title);
  const subjects = [];
  const seen = new Set();
  for (const q of [...new Set([title, base, base + " Hindi"])]) {
    if (!q) continue;
    const resp = await mbRequest(
      "POST",
      `/subject/search?host=${MB_HOST}`,
      JSON.stringify({ keyword: q, page: 1, perPage: 20 }),
      debug,
    ).catch(() => null);
    const items = resp?.data?.items || resp?.data?.list || [];
    debug.push(`search "${q}" results=${items.length}`);
    for (const s of items) {
      const sub = {
        id: String(s.subjectId || ""),
        title: s.title || "",
        isSeries: Number(s.subjectType) === 2,
        year: (String(s.releaseDate || "").match(/(19|20)\d{2}/) || [null])[0],
        detailPath: s.detailPath || "",
      };
      // Season subjects share one subjectId, dedupe on id+title.
      const key = sub.id + "|" + sub.title;
      if (sub.id && sub.detailPath && !seen.has(key)) {
        seen.add(key);
        subjects.push(sub);
      }
    }
  }

  const matched = mbPick(subjects, base, isTv, year, season);
  debug.push(`matched=${matched.length}`);
  const out = [];
  for (const sub of matched) {
    const data = await mbPlayV2(sub, isTv ? season : 0, isTv ? episode : 0, debug)
      .catch((e) => {
        debug.push(`play error ${String(e && e.message || e).slice(0, 80)}`);
        return null;
      });
    debug.push(
      `play-data hasResource=${Boolean(data && data.hasResource)} streams=${(data?.streams || []).length} dash=${(data?.dash || []).length} hls=${(data?.hls || []).length}`,
    );
    if (!data || !data.hasResource) continue;
    for (const key of ["streams", "dash", "hls"]) {
      const arr = data[key];
      if (!Array.isArray(arr)) continue;
      for (const st of arr) {
        const url = st.url || "";
        if (!url.startsWith("http")) continue;
        const size = Number(st.size || 0);
        if (size && size < 5 * 1024 * 1024) continue; // sample clip
        const height = mbResolution(st);
        out.push({
          id: "moviebox-mint-" + out.length,
          url,
          streamUrl: url,
          downloadUrl: url,
          quality: height + "p",
          height,
          size: fmtSize(size),
          sizeBytes: size,
          format: key === "dash" || url.includes(".mpd") ? "DASH" : "MP4",
          language: mbLanguageOf(sub.title),
          source: "MovieBox",
          provider: "MovieBox",
          scraperName: "MovieBox",
          rawLabel: `MovieBox ${height}p`,
          isHls: key === "hls" || url.includes(".m3u8"),
          browserDirect: true,
        });
      }
    }
    if (out.length >= 8) break;
  }

  const dedup = new Map();
  for (const r of out) {
    const k = r.url.split("?")[0];
    if (!dedup.has(k)) dedup.set(k, r);
  }
  const langRank = (r) => (r.language === "Hindi" ? 0 : r.language === "English" ? 2 : 1);
  return [...dedup.values()]
    .sort((a, b) => langRank(a) - langRank(b) || b.height - a.height)
    .map((r, i) => ({ ...r, id: "moviebox-mint-" + i }));
}

async function getRows(params, fresh, debug) {
  const key = [
    mbNorm(params.title),
    params.year || "",
    params.isTv ? 1 : 0,
    params.season,
    params.episode,
  ].join("|");
  if (!fresh) {
    const hit = rowCache.get(key);
    if (hit && hit.exp > Date.now()) {
      debug.push("cache hit");
      return hit.rows;
    }
    if (inflight.has(key)) return inflight.get(key);
  }
  const p = (async () => {
    let rows = await extractRows(params, debug);
    if (!rows.length) {
      // One fresh guest + play session retry: a stale session can
      // mint zero rows while a fresh one works.
      debug.push("rows=0 retry fresh session");
      mbToken = null;
      mbTokenAt = 0;
      mbPlaySession = null;
      rows = await extractRows(params, debug);
    }
    if (rows.length) {
      rowCache.set(key, { rows, exp: Date.now() + 5 * 60 * 1000 });
      if (rowCache.size > 100) rowCache.delete(rowCache.keys().next().value);
    }
    return rows;
  })();
  if (!fresh) {
    inflight.set(key, p);
    p.catch(() => {}).finally(() => inflight.delete(key));
  }
  return p;
}

async function handle(req) {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (url.pathname === "/health" || url.searchParams.get("health") === "1") {
    return json(req, { ok: true, relay: "vercel-moviebox-mint", v: 1 });
  }
  if (!["/moviebox","/","/api/moviebox"].includes(url.pathname)) {
    return json(req, { ok: false, error: "not found" }, 404);
  }
  const title = url.searchParams.get("title") || "";
  if (!title) return json(req, { ok: false, error: "title required", rows: [] }, 400);
  const params = {
    title,
    year: url.searchParams.get("year") || "",
    isTv: url.searchParams.get("type") === "tv",
    season: Number(url.searchParams.get("season") || 1) || 1,
    episode: Number(url.searchParams.get("episode") || 1) || 1,
  };
  const debug = [];
  try {
    const rows = await getRows(
      params,
      url.searchParams.get("fresh") === "1",
      debug,
    );
    const body = { ok: rows.length > 0, rows };
    if (url.searchParams.get("debug") === "1") body.debug = debug;
    return json(req, body, rows.length ? 200 : 502);
  } catch (e) {
    const body = {
      ok: false,
      error: "moviebox mint failed",
      detail: String(e && e.message || e).slice(0, 120),
      rows: [],
    };
    if (url.searchParams.get("debug") === "1") body.debug = debug;
    return json(req, body, 502);
  }
}



// Vercel Node function adapter (also runnable under plain Node for local test).
export default async function vercelHandler(req, res) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers.host || "localhost";
  const request = new Request(`${proto}://${host}${req.url}`, {
    method: req.method,
    headers: req.headers,
  });
  const response = await handle(request);
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  res.end(Buffer.from(await response.arrayBuffer()));
}
export { handle };
