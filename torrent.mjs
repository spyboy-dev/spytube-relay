// Server-side torrent range streaming for exact Torrent row taps.
// Browser WebRTC swarms often have no reachable peers; Render has
// normal peer TCP egress, so the relay joins the swarm and serves
// HTTP Range reads of the video file to the MSE player.
import WebTorrent from 'webtorrent';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
  'Access-Control-Allow-Headers': 'Range,Content-Type',
  'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Content-Type,Accept-Ranges',
};
const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.dler.org:6969/announce',
  'https://tracker.tamersunion.org:443/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.dler.org:6969/announce',
];
let client = null;
const torrents = new Map(); // hash -> {torrent, file, last}

function getClient() {
  if (!client) client = new WebTorrent({ maxConns: 30 });
  return client;
}

const HTTP_TRACKERS = [
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.internetwarriors.net:1337/announce',
  'http://open.tracker.cl:1337/announce',
  'http://tracker.tryhackx.org:6969/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'http://tracker.dler.org:6969/announce',
  'https://tracker.tamersunion.org:443/announce',
];
async function torrentPeers(hash) {
  const enc = [...Buffer.from(hash, 'hex')].map(b => '%' + b.toString(16).padStart(2, '0')).join('');
  const q = 'info_hash=' + enc + '&peer_id=-SP0001-123456789012&port=6881&uploaded=0&downloaded=0&left=1000000&compact=1&event=started&numwant=80';
  const lists = await Promise.all(HTTP_TRACKERS.map(async (tr) => {
    try {
      const r = await fetch(tr + '?' + q, { signal: AbortSignal.timeout(10000) });
      const buf = Buffer.from(await r.arrayBuffer());
      const i = buf.indexOf('5:peers'); if (i < 0) return [];
      const rest = buf.slice(i + 7); const colon = rest.indexOf(58);
      const len = parseInt(rest.slice(0, colon).toString());
      const peers = rest.slice(colon + 1, colon + 1 + len); const out = [];
      for (let k = 0; k + 6 <= peers.length; k += 6)
        out.push(peers[k] + '.' + peers[k+1] + '.' + peers[k+2] + '.' + peers[k+3] + ':' + peers.readUInt16BE(k + 4));
      return out;
    } catch (_) { return []; }
  }));
  return [...new Set(lists.flat())];
}

async function getTorrent(hash, dn) {
  const hit = torrents.get(hash);
  if (!hit && torrents.size >= 2) throw new Error('torrent busy, retry');
  // Concurrent range requests (MSE parallelism) must share one join;
  // returning the half-built entry crashed on entry.file.length.
  if (hit) { hit.last = Date.now(); return hit.promise; }
  const magnet = `magnet:?xt=urn:btih:${hash}` +
    (dn ? `&dn=${encodeURIComponent(dn)}` : '') +
    TRACKERS.map(t => `&tr=${encodeURIComponent(t)}`).join('');
  const torrent = getClient().add(magnet, { destroyStoreOnDestroy: true });
  // HTTP tracker announce + addPeer: UDP trackers/DHT are often
  // blocked on PaaS egress, HTTP announce still returns peers.
  const announce = () => torrentPeers(hash).then(peers => {
    for (const peer of peers) { try { torrent.addPeer(peer); } catch (_) {} }
  }).catch(() => {});
  announce();
  // One announce can return zero peers for a seeded swarm (tracker
  // flake); re-announce until metadata lands instead of sitting at
  // 0 peers for the whole metadata window.
  const reannounce = setInterval(() => {
    if (torrent.destroyed || torrent.metadata) { clearInterval(reannounce); return; }
    announce();
  }, 20000);
  reannounce.unref?.();
  const entry = { torrent, file: null, last: Date.now(), promise: null };
  torrents.set(hash, entry);
  entry.promise = (async () => {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('torrent metadata timeout')), 90000);
    torrent.once('metadata', () => { clearTimeout(timer); resolve(); });
    torrent.once('error', (e) => { clearTimeout(timer); reject(e); });
  }).catch((e) => {
    torrents.delete(hash);
    try { torrent.destroy(); } catch (_) {}
    throw e;
  });
  const videos = torrent.files.filter(f => /\.(mkv|mp4|m4v|webm|avi)$/i.test(f.name));
  entry.file = videos.sort((a, b) => b.length - a.length)[0] || torrent.files[0];
  for (const f of torrent.files) { if (f !== entry.file) f.deselect(); }
  // Header + tail pieces gate MSE start (MP4 moov / MKV SeekHead).
  try {
    const n = torrent.pieces ? torrent.pieces.length : 0;
    if (n) { torrent.critical(0, Math.min(8, n - 1)); torrent.critical(Math.max(0, n - 4), n - 1); }
  } catch (_) {}
  return entry;
  })();
  return entry.promise;
}

// Warm/status: frontend polls this while the swarm joins so the exact
// tap shows progress instead of dying on the 45s MSE timeout (metadata
// alone can take longer; the old flow timed out then fell to WebRTC
// with no peers and reported unavailable).
export async function handleTorrentStatus(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  const hash = (url.searchParams.get('hash') || '').toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
    return res.end('{"error":"bad hash"}');
  }
  const p = getTorrent(hash, url.searchParams.get('dn') || '');
  p.catch(() => {});
  const entry = torrents.get(hash);
  const t = entry && entry.torrent;
  const ready = !!(entry && entry.file);
  res.writeHead(200, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  return res.end(JSON.stringify({
    ready,
    peers: t ? t.numPeers : 0,
    progress: t ? Number((t.progress || 0).toFixed(4)) : 0,
    file: ready ? entry.file.name : null,
    length: ready ? entry.file.length : 0,
  }));
}

// Idle cleanup: free swarm + disk after 3 minutes unused.
setInterval(() => {
  const now = Date.now();
  for (const [hash, e] of torrents) {
    if (now - e.last > 120000) {
      torrents.delete(hash);
      try { e.torrent.destroy(); } catch (_) {}
    }
  }
  // /tmp guard: piece store grew past 2GB before. When no torrent is
  // live, clear the store so disk/RAM pressure cannot accumulate.
  if (torrents.size === 0) {
    try { fs.rmSync(path.join(os.tmpdir(), 'webtorrent'), { recursive: true, force: true }); } catch (_) {}
  }
}, 60000).unref?.();

export async function handleTorrent(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  const hash = (url.searchParams.get('hash') || '').toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    res.writeHead(400, { ...CORS, 'Content-Type': 'application/json' });
    return res.end('{"error":"bad hash"}');
  }
  let entry;
  try {
    entry = await getTorrent(hash, url.searchParams.get('dn') || '');
  } catch (e) {
    res.writeHead(502, { ...CORS, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
  entry.last = Date.now();
  const file = entry.file;
  const total = file.length;
  const type = /\.mkv$/i.test(file.name) ? 'video/x-matroska'
    : /\.webm$/i.test(file.name) ? 'video/webm' : 'video/mp4';
  let start = 0, end = total - 1, status = 200;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { ...CORS, 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    status = 206;
  }
  res.writeHead(status, {
    ...CORS,
    'Content-Type': type,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
    'Cache-Control': 'no-store',
    'x-spy-relay': 'render-torrent',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = file.createReadStream({ start, end });
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; entry.last = Date.now(); resolve(); } };
    req.on('close', () => { try { stream.destroy(); } catch (_) {} finish(); });
    stream.on('error', () => { try { res.end(); } catch (_) {} finish(); });
    res.on('finish', finish);
    res.on('close', finish);
    stream.pipe(res);
  });
}
