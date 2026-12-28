// Node entry (Render): extraction + external playback relay, zero VM.
// Memory-bounded for the 512MB instance: heavy routes run under
// concurrency semaphores with a short queue, then 503 backpressure
// instead of piling up until the OOM killer takes the whole relay.
import http from 'node:http';
import { handleRelay } from './handler.mjs';
import { handleTorrent, handleTorrentStatus } from './torrent.mjs';
import { extractionHandler } from './extraction.mjs';
const port = Number(process.env.PORT || 8787);

// Semaphore with bounded queue + wait timeout. Returns a release
// function, or null when saturated (caller answers 503).
function makeGate(maxActive, maxQueue, waitMs) {
  let active = 0;
  const queue = [];
  return function acquire() {
    if (active < maxActive) { active++; return Promise.resolve(release); }
    if (queue.length >= maxQueue) return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        resolve(null);
      }, waitMs);
      entry.timer.unref?.();
      queue.push(entry);
    });
    function release() {
      const next = queue.shift();
      if (next) { clearTimeout(next.timer); next.resolve(release); }
      else active--;
    }
  };
}
// Extraction fans out to many scrapers per title: 2 at a time.
const extractGate = makeGate(2, 6, 30000);
// Playback proxy streams segments/files: more parallel, still capped.
const playGate = makeGate(6, 12, 20000);
// Torrent range streams hold swarm pieces: 2 at a time.
const torrentGate = makeGate(2, 4, 20000);

const RSS_LIMIT = 430 * 1024 * 1024;
function rss() { return process.memoryUsage().rss; }
// Periodic guard: shed caches via GC hint when exposed, log pressure.
setInterval(() => {
  const r = rss();
  if (r > RSS_LIMIT) {
    console.warn('rss pressure', Math.round(r / 1048576) + 'MB');
    try { global.gc && global.gc(); } catch (_) {}
  }
}, 30000).unref?.();

function busy(res) {
  if (!res.headersSent) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Retry-After': '5' });
    res.end(JSON.stringify({ error: 'relay busy, retry' }));
  }
}

http.createServer(async (req, res) => {
  let release = null;
  try {
    const u = new URL(req.url, 'http://localhost');
    const isHealth = u.pathname === '/health';
    const isExtract = ['/api/streams', '/api/downloads', '/api/resolve'].includes(u.pathname);
    const isTorrent = u.pathname === '/torrent';
    // RSS guard: reject new heavy work before the OOM killer does.
    if (!isHealth && rss() > RSS_LIMIT) return busy(res);
    if (isExtract) { release = await extractGate(); if (!release) return busy(res); }
    else if (isTorrent) { release = await torrentGate(); if (!release) return busy(res); }
    else if (!isHealth && u.pathname !== '/torrent-status') {
      release = await playGate(); if (!release) return busy(res);
    }
    if (isTorrent) return await handleTorrent(req, res, u);
    if (u.pathname === '/torrent-status') return await handleTorrentStatus(req, res, u);
    if (isExtract || isHealth) return await extractionHandler(req, res);
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const request = new Request(`${proto}://${req.headers.host || 'localhost'}${req.url}`, {
      method: req.method,
      headers: req.headers,
    });
    const response = await handleRelay(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body || req.method === 'HEAD') return res.end();
    // Stream with backpressure; stop pulling upstream the moment the
    // client goes away instead of buffering into a dead socket.
    const reader = response.body.getReader();
    let closed = false;
    res.on('close', () => { closed = true; try { reader.cancel(); } catch (_) {} });
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise(r => res.once('drain', r));
    }
    if (!closed) res.end();
  } catch (e) {
    console.error('relay error', e && e.stack || e);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'relay failed', detail: String(e && e.message || e).slice(0, 120) }));
    } else { try { res.destroy(); } catch (_) {} }
  } finally {
    if (release) release();
  }
}).listen(port, () => console.log('spytube relay v7 memory-bounded extraction+external on', port));
