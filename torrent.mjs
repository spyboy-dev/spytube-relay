// Server-side torrent range streaming for exact Torrent row taps.
// Browser WebRTC swarms often have no reachable peers; Render has
// normal peer TCP egress, so the relay joins the swarm and serves
// HTTP Range reads of the video file to the MSE player.
import WebTorrent from 'webtorrent';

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
  'https://tracker.tamersunion.org:443/announce',
  'http://tracker.openbittorrent.com:80/announce',
];
let client = null;
const torrents = new Map(); // hash -> {torrent, file, last}

function getClient() {
  if (!client) client = new WebTorrent({ maxConns: 60 });
  return client;
}

const HTTP_TRACKERS = [
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.internetwarriors.net:1337/announce',
  'http://open.tracker.cl:1337/announce',
  'http://tracker.tryhackx.org:6969/announce',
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
  if (hit) { hit.last = Date.now(); return hit; }
  const magnet = `magnet:?xt=urn:btih:${hash}` +
    (dn ? `&dn=${encodeURIComponent(dn)}` : '') +
    TRACKERS.map(t => `&tr=${encodeURIComponent(t)}`).join('');
  const torrent = getClient().add(magnet, { destroyStoreOnDestroy: true });
  // HTTP tracker announce + addPeer: UDP trackers/DHT are often
  // blocked on PaaS egress, HTTP announce still returns peers.
  torrentPeers(hash).then(peers => {
    for (const peer of peers) { try { torrent.addPeer(peer); } catch (_) {} }
  }).catch(() => {});
  const entry = { torrent, file: null, last: Date.now() };
  torrents.set(hash, entry);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('torrent metadata timeout')), 55000);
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
  return entry;
}

// Idle cleanup: free swarm + disk after 3 minutes unused.
setInterval(() => {
  const now = Date.now();
  for (const [hash, e] of torrents) {
    if (now - e.last > 180000) {
      torrents.delete(hash);
      try { e.torrent.destroy(); } catch (_) {}
    }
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
  req.on('close', () => { try { stream.destroy(); } catch (_) {} });
  stream.on('error', () => { try { res.end(); } catch (_) {} });
  stream.pipe(res);
}
