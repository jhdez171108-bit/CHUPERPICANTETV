import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAuthorizedLiveStream } from './provider-adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const channelsPath = path.join(root, 'data', 'channels.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const BASE_URL = (process.env.ADDON_BASE_URL || '').replace(/\/$/, '');
const ADDON_ID = 'com.chuperpicantetv.live';
const CATALOG_ID = 'chuperpicantetv_live';

function readChannels() {
  const rows = JSON.parse(fs.readFileSync(channelsPath, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('data/channels.json must contain an array');
  return rows.filter(c => c && typeof c.code === 'string' && typeof c.name === 'string');
}
function makeId(code) {
  return 'chuperpicante_' + code.replace(/[^A-Za-z0-9_-]/g, '_');
}
function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(value));
}
function getId(pathname, kind) {
  const m = pathname.match(new RegExp('^/' + kind + '/tv/([^/]+)\\.json$'));
  return m ? decodeURIComponent(m[1]) : null;
}
const server = http.createServer(async (req, res) => {\n  res.setHeader('access-control-allow-origin', '*');\n  res.setHeader('access-control-allow-methods', 'GET, OPTIONS');\n  res.setHeader('access-control-allow-headers', 'Content-Type');\n  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
    const channels = readChannels();
    const metas = channels.map(c => ({
      id: makeId(c.code),
      type: 'tv',
      name: c.name,
      ...(typeof c.logo === 'string' && /^https:\/\//i.test(c.logo) ? { poster: c.logo } : {}),
      description: 'Canal de televisión en vivo'
    }));
    if (url.pathname === '/health') return json(res, 200, { status: 'ok', addon: 'CHUPERPICANTETV', channelCount: metas.length });
    if (url.pathname === '/manifest.json') {
      return json(res, 200, {
        id: ADDON_ID,
        version: '1.1.0',
        name: 'CHUPERPICANTETV',
        description: 'Televisión en vivo. Catálogo de canales.',
        ...(BASE_URL ? { logo: BASE_URL + '/logo.svg' } : {}),
        resources: ['catalog', 'meta', 'stream'],
        types: ['tv'],
        idPrefixes: ['chuperpicante_'],
        catalogs: [{ type: 'tv', id: CATALOG_ID, name: 'CHUPERPICANTETV · TV en vivo' }]
      });
    }
    if (url.pathname === '/catalog/tv/' + CATALOG_ID + '.json') return json(res, 200, { metas });
    const metaId = getId(url.pathname, 'meta');
    if (metaId) {
      const meta = metas.find(m => m.id === metaId);
      return meta ? json(res, 200, { meta }) : json(res, 404, { error: 'channel_not_found' });
    }
    const streamId = getId(url.pathname, 'stream');
    if (streamId) {
      const channel = channels.find(c => makeId(c.code) === streamId);
      if (!channel) return json(res, 404, { error: 'channel_not_found' });
      const stream = await resolveAuthorizedLiveStream(channel);
      return json(res, 200, { streams: Array.isArray(stream) ? stream : [] });
    }
    return json(res, 404, { error: 'not_found' });
  } catch (error) {
    // Do not log request headers, credentials, tokens, licenses, or upstream bodies.
    console.error('[CHUPERPICANTETV] request failed:', error?.message || 'unknown_error');
    return json(res, 500, { error: 'internal_error' });
  }
});
server.listen(PORT, HOST, () => {
  console.log('[CHUPERPICANTETV] backend listening on ' + HOST + ':' + PORT);
});
