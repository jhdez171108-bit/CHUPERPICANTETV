import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createVodStreamManager } = require('../xuper-proxy/vod-stream.js');

// Media TS simulada: 2 trozos (el primero de 4 MiB alineado a paquetes de
// 188 bytes y el segundo con el resto). Cada byte es i % 251 para verificar
// que cada segmento trae exactamente su tramo.
const PACKET = 188;
const CHUNK = Math.ceil((4 * 1024 * 1024) / PACKET) * PACKET;
const SIZE = CHUNK + PACKET * 1000;
function buildMediaSized(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = i % 251;
  buf[0] = 0x47;
  return buf;
}
function buildMedia() {
  return buildMediaSized(SIZE);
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
  const hits = { ranges: [] };
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const ignoreRange = req.url.indexOf('IGNORE') >= 0;
      if (!ignoreRange && req.headers.range) hits.ranges.push(String(req.headers.range));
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
    server.listen(0, '127.0.0.1', () => { server.hits = hits; resolve(server); });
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
const waitFor = async (pred, ms) => {
  const limit = Date.now() + (ms || 2000);
  while (Date.now() < limit && !pred()) await new Promise(resolve => setTimeout(resolve, 10));
};

test('vod-stream: al servir la playlist se adelantan los primeros trozos y luego se sirven de cache', async () => {
  const cdn = await startCdn(MEDIA);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'PREF', { durationSeconds: 3600 });
    const sid = sidOf(opened);
    await (await fetch(proxyBase + opened.url)).text();
    // El trozo 0 se pide en 4 rangos de ~1 MiB y el trozo 1 en uno solo.
    const partSize = Math.ceil(CHUNK / 4);
    const partRange = i => 'bytes=' + (i * partSize) + '-' + Math.min(CHUNK - 1, i * partSize + partSize - 1);
    const seg1Range = 'bytes=' + CHUNK + '-' + (SIZE - 1);
    await waitFor(() => [0, 1, 2, 3].every(i => cdn.hits.ranges.includes(partRange(i))) &&
      cdn.hits.ranges.includes(seg1Range));
    await new Promise(resolve => setTimeout(resolve, 80));
    const before = cdn.hits.ranges.length;
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    const body0 = Buffer.from(await seg0.arrayBuffer());
    assert.equal(body0.length, CHUNK);
    assert.ok(body0.equals(MEDIA.subarray(0, CHUNK)));
    const seg1 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/1.ts');
    assert.equal(seg1.status, 200);
    assert.ok(Buffer.from(await seg1.arrayBuffer()).equals(MEDIA.subarray(CHUNK)));
    // El reproductor no repitio ninguna descarga: ya estaban en memoria.
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(cdn.hits.ranges.length, before);
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: cada trozo grande se pide en rangos paralelos que cubren el tramo exacto', async () => {
  const cdn = await startCdn(MEDIA);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'PARTS', { durationSeconds: 3600 });
    const sid = sidOf(opened);
    await (await fetch(proxyBase + opened.url)).text();
    await waitFor(() => cdn.hits.ranges.length >= 5);
    const partSize = Math.ceil(CHUNK / 4);
    const expected = [0, 1, 2, 3].map(i => ({
      start: i * partSize,
      end: Math.min(CHUNK - 1, i * partSize + partSize - 1)
    }));
    assert.equal(expected[0].start, 0);
    assert.equal(expected[3].end, CHUNK - 1);
    for (let i = 1; i < expected.length; i++) assert.equal(expected[i].start, expected[i - 1].end + 1);
    for (const part of expected) {
      assert.ok(cdn.hits.ranges.includes('bytes=' + part.start + '-' + part.end),
        'falta el rango ' + part.start + '-' + part.end);
    }
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    assert.ok(Buffer.from(await seg0.arrayBuffer()).equals(MEDIA.subarray(0, CHUNK)));
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: pedir un trozo adelanta los siguientes', async () => {
  const media = buildMediaSized(CHUNK * 3 + PACKET * 500);
  const cdn = await startCdn(media);
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVod(proxyBase, baseOf(cdn), 'NEXT', { durationSeconds: 3600 });
    const sid = sidOf(opened);
    await (await fetch(proxyBase + opened.url)).text();
    await waitFor(() => cdn.hits.ranges.length >= 5);
    const seg2 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/2.ts');
    assert.equal(seg2.status, 200);
    const body = Buffer.from(await seg2.arrayBuffer());
    assert.equal(body.length, CHUNK);
    assert.ok(body.equals(media.subarray(CHUNK * 2, CHUNK * 3)));
    // El trozo 3 se baja por adelantado sin que el reproductor lo pida.
    await waitFor(() => cdn.hits.ranges.some(r => r.indexOf('bytes=' + CHUNK * 3 + '-') === 0));
    assert.ok(cdn.hits.ranges.some(r => r.indexOf('bytes=' + CHUNK * 3 + '-') === 0));
    const seg3 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/3.ts');
    assert.equal(seg3.status, 200);
    const tail = Buffer.from(await seg3.arrayBuffer());
    assert.ok(tail.equals(media.subarray(CHUNK * 3)));
  } finally {
    proxy.close();
    cdn.close();
  }
});

test('vod-stream: el trozo en disco lo reutiliza otra sesión sin volver al CDN', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chuper-vod-disk-'));
  const cdn = await startCdn(MEDIA);
  const manager = createVodStreamManager({ vodDiskDir: dir, vodDiskMaxBytes: 64 * 1024 * 1024 });
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const first = await openVod(proxyBase, baseOf(cdn), 'DISKSHARE', { durationSeconds: 3600 });
    const sid1 = sidOf(first);
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid1 + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    assert.ok(Buffer.from(await seg0.arrayBuffer()).equals(MEDIA.subarray(0, CHUNK)));
    // El adelanto guarda los dos trozos en disco.
    await waitFor(() => fs.readdirSync(dir).filter(n => n.endsWith('.seg')).length >= 2);
    assert.ok(fs.readdirSync(dir).filter(n => n.endsWith('.seg')).length >= 2);
    // Segunda sesión (otro sid, otra copia firmada) sobre el mismo título.
    const second = await openVod(proxyBase, baseOf(cdn), 'DISKSHARE', { durationSeconds: 3600 });
    const sid2 = sidOf(second);
    assert.notEqual(sid1, sid2);
    await new Promise(resolve => setTimeout(resolve, 150));
    const before = cdn.hits.ranges.length;
    const again0 = await fetch(proxyBase + '/xuper/vod/' + sid2 + '/seg/0.ts');
    assert.equal(again0.status, 200);
    assert.ok(Buffer.from(await again0.arrayBuffer()).equals(MEDIA.subarray(0, CHUNK)));
    const again1 = await fetch(proxyBase + '/xuper/vod/' + sid2 + '/seg/1.ts');
    assert.equal(again1.status, 200);
    assert.ok(Buffer.from(await again1.arrayBuffer()).equals(MEDIA.subarray(CHUNK)));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(cdn.hits.ranges.length, before);
  } finally {
    proxy.close();
    cdn.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vod-stream: la caché en disco respeta el tope y expulsa lo más viejo', async () => {
  const { createVodDiskCache } = require('../xuper-proxy/vod-disk-cache.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chuper-vod-cap-'));
  try {
    const cache = createVodDiskCache({ dir, maxBytes: 10 });
    cache.put('a.seg', Buffer.alloc(6, 1));
    await waitFor(() => fs.existsSync(path.join(dir, 'a.seg')));
    assert.ok(fs.existsSync(path.join(dir, 'a.seg')));
    cache.put('b.seg', Buffer.alloc(6, 2));
    await waitFor(() => fs.existsSync(path.join(dir, 'b.seg')));
    await waitFor(() => !fs.existsSync(path.join(dir, 'a.seg')));
    assert.ok(!fs.existsSync(path.join(dir, 'a.seg')));
    assert.equal(cache.stats().bytes, 6);
    const got = await new Promise(resolve => cache.get('b.seg', (error, buf) => resolve(buf)));
    assert.equal(got.length, 6);
    const none = await new Promise(resolve => cache.get('a.seg', (error, buf) => resolve(buf)));
    assert.equal(none, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function startCustomCdn(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// CDN configurable por pruebas de espejos: responde 206 a los rangos; los
// pequeños (la sonda bytes=0-1) y los grandes (tramos de 1 MiB) pueden llevar
// retraso propio o devolver error.
function rangeCdn(media, opts) {
  const o = opts || {};
  const size = media.length;
  const hits = { ranges: [] };
  return startCustomCdn((req, res) => {
    const range = String(req.headers.range || '');
    hits.ranges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(Number(m[2]), size - 1) : size - 1;
    const small = end - start <= 64;
    const delay = small ? (o.probeDelayMs || 0) : (o.partDelayMs || 0);
    const send = () => {
      try {
        if (res.writableEnded || res.destroyed) return;
        if (!small && o.partStatus) {
          res.writeHead(o.partStatus, { 'Content-Type': 'text/plain' });
          res.end('x');
          return;
        }
        const body = media.subarray(start, end + 1);
        const headers = { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.length), 'Accept-Ranges': 'bytes' };
        if (m) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
        res.writeHead(m ? 206 : 200, headers);
        res.end(body);
      } catch (e) { /* nada */ }
    };
    if (delay > 0) setTimeout(send, delay).unref(); else send();
  }).then(server => { server.hits = hits; return server; });
}

function openVodCopies(proxyBase, copies) {
  return fetch(proxyBase + '/xuper/vod/openstream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ copies, ttlSeconds: 600, hls: true, durationSeconds: 3600 })
  }).then(res => { assert.equal(res.status, 200); return res.json(); });
}

test('vod-stream: con varios espejos elige el que responde y el otro queda de respaldo', async () => {
  const good = await startCdn(MEDIA);
  const dead = await startCustomCdn((req, res) => { res.writeHead(403, { 'Content-Type': 'text/html' }); res.end('no'); });
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVodCopies(proxyBase, [
      { url: baseOf(dead) + '/vod/MIRROR_media.ts', auth: 'a', license: 'l', ext: 'ts' },
      { url: baseOf(good) + '/vod/MIRROR_media.ts', auth: 'a', license: 'l', ext: 'ts' }
    ]);
    const sid = sidOf(opened);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.match(playlist, /\/seg\/0\.ts/);
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    assert.ok(Buffer.from(await seg0.arrayBuffer()).equals(MEDIA.subarray(0, CHUNK)));
  } finally {
    proxy.close();
    good.close();
    dead.close();
  }
});

test('vod-stream: si una copia falla a mitad, el tramo pasa al siguiente espejo', async () => {
  const flaky = await rangeCdn(MEDIA, { partStatus: 500 });
  const good = await rangeCdn(MEDIA, { probeDelayMs: 80 });
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVodCopies(proxyBase, [
      { url: baseOf(flaky) + '/vod/FALLO_media.ts', auth: 'a', license: 'l', ext: 'ts' },
      { url: baseOf(good) + '/vod/FALLO_media.ts', auth: 'a', license: 'l', ext: 'ts' }
    ]);
    const sid = sidOf(opened);
    await (await fetch(proxyBase + opened.url)).text();
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    assert.ok(Buffer.from(await seg0.arrayBuffer()).equals(MEDIA.subarray(0, CHUNK)));
    const seg1 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/1.ts');
    assert.equal(seg1.status, 200);
    assert.ok(Buffer.from(await seg1.arrayBuffer()).equals(MEDIA.subarray(CHUNK)));
    assert.ok(flaky.hits.ranges.length > 0, 'la copia que falla debe haberse intentado');
    assert.ok(good.hits.ranges.length > 0, 'el respaldo debe haber servido el trozo');
  } finally {
    proxy.close();
    flaky.close();
    good.close();
  }
});

test('vod-stream: una copia lenta se refuerza con el otro espejo (hedge)', async () => {
  const slow = await rangeCdn(MEDIA, { partDelayMs: 2000 });
  const fast = await rangeCdn(MEDIA, { probeDelayMs: 80 });
  const manager = createVodStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openVodCopies(proxyBase, [
      { url: baseOf(slow) + '/vod/LENTO_media.ts', auth: 'a', license: 'l', ext: 'ts' },
      { url: baseOf(fast) + '/vod/LENTO_media.ts', auth: 'a', license: 'l', ext: 'ts' }
    ]);
    const sid = sidOf(opened);
    const started = Date.now();
    await (await fetch(proxyBase + opened.url)).text();
    const seg0 = await fetch(proxyBase + '/xuper/vod/' + sid + '/seg/0.ts');
    assert.equal(seg0.status, 200);
    const body = Buffer.from(await seg0.arrayBuffer());
    const elapsed = Date.now() - started;
    assert.ok(body.equals(MEDIA.subarray(0, CHUNK)));
    assert.ok(elapsed < 1900, 'el resguardo debe adelantar al espejo lento (tardó ' + elapsed + ' ms)');
    assert.ok(fast.hits.ranges.some(r => r.indexOf('bytes=') === 0 && r !== 'bytes=0-1'));
  } finally {
    proxy.close();
    slow.close();
    fast.close();
  }
});