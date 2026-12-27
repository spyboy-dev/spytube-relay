// Node entry (Render): extraction + external playback relay, zero VM.
import http from 'node:http';
import { handleRelay } from './handler.mjs';
import { extractionHandler } from './extraction.mjs';
const port = Number(process.env.PORT || 8787);
http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'https://spytube.in').pathname;
    if (['/api/streams','/api/downloads','/api/resolve','/health'].includes(path)) return await extractionHandler(req, res);
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const request = new Request(`${proto}://${req.headers.host || 'localhost'}${req.url}`, { method: req.method, headers: req.headers });
    const response = await handleRelay(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body || req.method === 'HEAD') return res.end();
    for await (const chunk of response.body) { if (!res.write(chunk)) await new Promise(r => res.once('drain', r)); }
    res.end();
  } catch (_) {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end('{"error":"relay failed"}');
  }
}).listen(port, () => console.log('spytube relay v6 extraction+external on', port));
