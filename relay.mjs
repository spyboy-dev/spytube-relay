// Node entry (Render): extraction + external playback relay, zero VM.
import http from 'node:http';
import { handleRelay } from './handler.mjs';
import { handleTorrent, handleTorrentStatus } from './torrent.mjs';
import { extractionHandler } from './extraction.mjs';
const port = Number(process.env.PORT || 8787);
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/torrent') return await handleTorrent(req, res, u);
    if (u.pathname === '/torrent-status') return await handleTorrentStatus(req, res, u);
    if (['/api/streams', '/api/downloads', '/api/resolve', '/health'].includes(u.pathname)) return await extractionHandler(req, res);
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const request = new Request(`${proto}://${req.headers.host || 'localhost'}${req.url}`, {
      method: req.method,
      headers: req.headers,
    });
    const response = await handleRelay(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body || req.method === 'HEAD') return res.end();
    for await (const chunk of response.body) {
      if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
    }
    res.end();
  } catch (e) {
    console.error('relay error', e && e.stack || e);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'relay failed', detail: String(e && e.message || e).slice(0, 120) }));
    } else { try { res.destroy(); } catch (_) {} }
  }
}).listen(port, () => console.log('spytube relay v6 extraction+external on', port));
