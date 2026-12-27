import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createVodStreamManager } = require('../xuper-proxy/vod-stream.js');

// Media TS simulada: 2 trozos (el primero de 4 MiB alineado a paquetes de
// 188 bytes y el segundo con el resto). Cada byte es i % 251 para verificar
// que cada segmento trae exactamente su tramo.
const PACKET = 188;
const CHUNK = Math.ceil((4 * 1024 * 1024) / PACKET) * PACKET;
const SIZE = CHUNK + PACKET * 1000;
function buildMedia() {
  const buf = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) buf[i] = i % 251;
  buf[0] = 0x47;
  return buf;
}
const MEDIA = buildMedia();

// MPEG-TS sintético de paquetes PES de vídeo con PTS creciente de 10 s a 100 s:
// la duración medida por PTS debe ser 90 s.
function buildPtsMedia(startSec, endSec) {
  const size = Math.ceil(SIZE / PACKET) * PACKET;
  const buf = Buffer.alloc(size);
  const packets = size / PACKET;
  for (let i = 0; i < packets; i++) {
    const p = i * PACKET;
    const pts = Math.round((startSec + (endSec - startSec) * i / (packets - 1)) * 90000);
    buf[p] = 0x47;
    buf[p + 1] = 0x40;
    buf[p + 2] = 0x20;
    buf[p + 3] = 0x10;
    buf[p + 4] = 0x00;
    buf[p + 5] = 0x00;
    buf[p + 6] = 0x01;
    buf[p + 7] = 0xe0;
    buf[p + 10] = 0x80;
    buf[p + 11] = 0x80;
    buf[p + 12] = 0x05;
    buf[p + 13] = ((pts / 0x40000000) & 0x0e) | 0x21;
    buf[p + 14] = (pts >> 22) & 0xff;
    buf[p + 15] = ((pts >> 14) & 0xfe) | 0x01;
    buf[p + 16] = (pts >> 7) & 0xff;
    buf[p + 17] = ((pts << 1) & 0xfe) | 0x01;
  }
  return buf;
}

function startCdn(media) {
  const size = media.length;
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const ignoreRange = req.url.indexOf('IGNORE') >= 0;
      const headers = { 'Content-Type': 'video/mp2t', 'Accept-Ranges': 'bytes' };
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''));
      if (!ignoreRange && m) {
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), size - 1);
        const body = media.subarray(start, end + 1);
        headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
        headers['Content-Length'] = String(body.length);
        res.writeHead(206, headers);
        res.end(body);
        return;
      }
      headers['Content-Length'] = String(size);
      res.writeHead(200, headers);
      res.end(media);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function startProxy(manager) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (!manager.handle(req, res)) {
        res.writeHead(404);
        res.end('fuera del proxy');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const baseOf = server => 'http://127.0.0.1:' + server.address().port;

async function openVod(proxyBase, cdnBase, name, extra) {
  const res = await fetch(proxyBase + '/xuper/vod/openstream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      copies: [{ url: cdnBase + '/vod/' + name + '_media.ts', auth: 'auth', license: 'lic', ext: 'ts' }],
      ttlSeconds: 600,
      hls: true,
      ...(extra || {})
    })
  });
  assert.equal(res.status, 200);
  return res.json();
}

const sidOf = opened => /^\/xuper\/vod\/([0-9a-f]{24})\/index\.m3u8$/.exec(opened.url)[1];

test('vod-stream: index.m3u8 clásico con segmentos .ts individuales', async () => {
  const cdn = await startCdn(MEDIA);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'HONOR', { durationSeconds: 3600 });
    assert.equal(opened.kind, 'hls');
    const sid = sidOf(opened);

    const playlistRes = await fetch(proxyBase + opened.url);
    assert.equal(playlistRes.status, 200);
    assert.match(playlistRes.headers.get('content-type'), /mpegurl/);
    const playlist = await playlistRes.text();
    assert.match(playlist, /^#EXTM3U\n/);
    assert.match(playlist, /#EXT-X-VERSION:3\n/);
    assert.match(playlist, /#EXT-X-TARGETDURATION:1800\n/);
    assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD\n/);
    assert.doesNotMatch(playlist, /BYTERANGE/);
    assert.match(playlist, new RegExp('/xuper/vod/' + sid + '/seg/0\\.ts\n'));
    assert.match(playlist, new RegExp('/xuper/vod/' + sid + '/seg/1\\.ts\n'));
    assert.match(playlist, /#EXT-X-ENDLIST\n$/);

    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    assert.equal(seg0.headers.get('content-type'), 'video/mp2t');
    assert.equal(Number(seg0.headers.get('content-length')), CHUNK);
    assert.equal(seg0.headers.get('content-range'), null);
    const body0 = Buffer.from(await seg0.arrayBuffer());
    assert.equal(body0.length, CHUNK);
    assert.equal(CHUNK % PACKET, 0);
    assert.ok(body0.equals(MEDIA.subarray(0, CHUNK)));

    const seg1 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/1.ts');
    assert.equal(seg1.status, 200);
    const body1 = Buffer.from(await seg1.arrayBuffer());
    assert.equal(body1.length, SIZE - CHUNK);
    assert.ok(body1.equals(MEDIA.subarray(CHUNK)));

    assert.equal((await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/2.ts')).status, 404);

    // Playlist por rangos sigue disponible como range.m3u8
    const range = await (await fetch(proxyBase + '/xuper/vod/' + sid + '/range.m3u8')).text();
    assert.match(range, /#EXT-X-VERSION:4\n/);
    assert.match(range, new RegExp('#EXT-X-BYTERANGE:' + CHUNK + '@0\\n'));
    assert.match(range, new RegExp('#EXT-X-BYTERANGE:' + (SIZE - CHUNK) + '@' + CHUNK + '\\n'));
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: duración real medida de los PTS del TS (EXTINF 90 s en 2 trozos)', async () => {
  const ptsMedia = buildPtsMedia(10, 100);
  const cdn = await startCdn(ptsMedia);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'PTS', { durationSeconds: 0 });
    const sid = sidOf(opened);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.match(playlist, /#EXT-X-TARGETDURATION:45\n/);
    assert.equal((playlist.match(/#EXTINF:45\.000,/g) || []).length, 2);
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: segmento correcto aunque el CDN ignore el Range', async () => {
  const cdn = await startCdn(MEDIA);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'IGNORE');
    const sid = sidOf(opened);

    const seg1 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/1.ts');
    assert.equal(seg1.status, 200);
    assert.equal(seg1.headers.get('content-type'), 'video/mp2t');
    assert.equal(Number(seg1.headers.get('content-length')), SIZE - CHUNK);
    const body1 = Buffer.from(await seg1.arrayBuffer());
    assert.equal(body1.length, SIZE - CHUNK);
    assert.ok(body1.equals(MEDIA.subarray(CHUNK)));
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: sesión inexistente responde 404', async () => {
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    assert.equal((await fetch(proxyBase + '/xuper/vod/' + 'f'.repeat(24) + '/seg/0.ts')).status, 404);
    assert.equal((await fetch(proxyBase + '/xuper/vod/' + 'f'.repeat(24) + '/index.m3u8')).status, 404);
  } finally {
    proxy.close();
  }
});