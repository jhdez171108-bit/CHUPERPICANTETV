import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLiveStreamManager } = require('../xuper-proxy/live-stream.js');

const TOKEN = '0123456789abcdef0123456789abcdef';
const SEGMENT = Buffer.alloc(1000, 0x47);

function authBaseFor(port) {
  return 'http://127.0.0.1:' + port + '/auth?token=' + TOKEN;
}

// CDN simulado: /live/<code>.m3u8 devuelve un manifiesto estilo Xuper (con
// tags propietarios y TARGETDURATION corto a proposito) y /seg/* el segmento.
function patternBuffer(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 7 + 13) & 0xff;
  return buf;
}

function startCdn(options) {
  options = options || {};
  const hits = { playlist: 0, segment: 0, ranges: 0, segmentUrls: [], rangeUrls: [] };
  const segmentBody = options.segmentSize ? patternBuffer(options.segmentSize) : SEGMENT;
  const state = {
    status: options.status || 200,
    sequence: options.sequence === undefined ? 100 : options.sequence,
    first: options.first === undefined ? 0 : options.first
  };
  const durations = options.durations || [6.006, 4.004];
  const count = options.count === undefined ? durations.length : options.count;
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const path = String(req.url || '').split('?')[0];
      if (path.indexOf('/seg/') === 0) {
        hits.segment++;
        hits.segmentUrls.push(String(req.url || ''));
        const range = options.ranges && req.headers.range
          ? /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range)) : null;
        if (range) {
          const total = segmentBody.length;
          const start = Number(range[1]);
          const end = range[2] ? Math.min(total - 1, Number(range[2])) : total - 1;
          const slice = segmentBody.subarray(start, end + 1);
          hits.ranges++;
          hits.rangeUrls.push(String(req.url || ''));
          res.writeHead(206, {
            'Content-Type': 'video/mp2t',
            'Content-Length': String(slice.length),
            'Content-Range': 'bytes ' + start + '-' + end + '/' + total
          });
          res.end(slice);
          return;
        }
        const delay = options.segmentDelayMs || 0;
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(segmentBody.length) });
        if (!delay) { res.end(segmentBody); return; }
        // Segmento lento: el CDN manda la primera mitad y tarda en mandar el resto.
        const half = segmentBody.length >> 1;
        res.write(segmentBody.subarray(0, half));
        setTimeout(() => res.end(segmentBody.subarray(half)), delay);
        return;
      }
      const match = /^\/live\/([^/]+)\.m3u8$/.exec(path);
      if (!match) { res.writeHead(404); res.end(); return; }
      hits.playlist++;
      if (state.status !== 200) {
        res.writeHead(state.status);
        res.end('nope');
        return;
      }
      const port = server.address().port;
      const target = options.targetDuration || 5;
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-ALLOW-CACHE:YES', '#EXT-X-MEDIA-SEQUENCE:' + state.sequence,
        '#EXT-X-TARGETDURATION:' + target];
      if (Array.isArray(options.extraTags)) lines.push(...options.extraTags);
      for (let i = 0; i < count; i++) {
        const index = state.first + i;
        const duration = durations[i % durations.length];
        lines.push('#EXT-SEGMENT:0-10,11-20/rd=' + index);
        lines.push('#EXTINF:' + duration.toFixed(3) + ', no desc');
        lines.push('http://127.0.0.1:' + port + '/seg/' + index + '.ts?rd=' + index);
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(lines.join('\n') + '\n');
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server, hits, state, port: server.address().port,
      advance(n) { state.first += n; state.sequence += n; }
    }));
  });
}

function startProxy(manager) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      if (!manager.handle(req, res)) { res.writeHead(404); res.end('fuera del proxy'); }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const baseOf = server => 'http://127.0.0.1:' + server.address().port;

async function openLive(proxyBase, cdns, playCode) {
  const res = await fetch(proxyBase + '/xuper/live/openstream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelCode: 'test', playCode: playCode || 'GOOD', license: 'lic', ttlSeconds: 600, cdns })
  });
  assert.equal(res.status, 200);
  return res.json();
}

function cdnEntry(port) {
  return { host: '127.0.0.1:' + port, scheme: 'http', authBase: authBaseFor(port) };
}

test('live-stream: playlist normalizado (sin tags propietarios, TARGETDURATION correcto)', async () => {
  const good = await startCdn({});
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(good.port)]);
    assert.match(opened.url, /^\/xuper\/live\/[0-9a-f]{24}\/playlist\.m3u8$/);

    const res = await fetch(proxyBase + opened.url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /mpegurl/);
    const playlist = await res.text();
    assert.match(playlist, /^#EXTM3U\n/);
    assert.match(playlist, /#EXT-X-TARGETDURATION:6\n/);
    assert.doesNotMatch(playlist, /#EXT-SEGMENT/);
    assert.doesNotMatch(playlist, /ALLOW-CACHE/);
    assert.match(playlist, /#EXTINF:6\.006, no desc\n/);
    const segmentLines = playlist.split('\n').filter(line => line.indexOf('/xuper/live/') === 0);
    assert.equal(segmentLines.length, 2);

    const seg = await fetch(proxyBase + segmentLines[0]);
    assert.equal(seg.status, 200);
    assert.equal(seg.headers.get('content-type'), 'video/mp2t');
    assert.equal(Number(seg.headers.get('content-length')), SEGMENT.length);
    const body = Buffer.from(await seg.arrayBuffer());
    assert.ok(body.equals(SEGMENT));
  } finally {
    proxy.close();
    for (const c of [good]) c.server.close();
  }
});

test('live-stream: TARGETDURATION del CDN mayor que los EXTINF se respeta', async () => {
  const good = await startCdn({ targetDuration: 9, durations: [2.002, 2.002] });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(good.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.match(playlist, /#EXT-X-TARGETDURATION:9\n/);
  } finally {
    proxy.close();
    good.server.close();
  }
});

test('live-stream: el CDN que responde 404 se prueba una sola vez por sesion', async () => {
  const dead = await startCdn({ status: 404 });
  const good = await startCdn({});
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    // El CDN muerto va primero, como en el portal real.
    const opened = await openLive(proxyBase, [cdnEntry(dead.port), cdnEntry(good.port)]);
    for (let i = 0; i < 4; i++) {
      const res = await fetch(proxyBase + opened.url);
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.equal(dead.hits.playlist, 1);
    assert.equal(good.hits.playlist, 4);
  } finally {
    proxy.close();
    dead.server.close();
    good.server.close();
  }
});

test('live-stream: si el CDN preferido empieza a fallar se vuelve a probar el otro', async () => {
  const first = await startCdn({});
  const second = await startCdn({});
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(first.port), cdnEntry(second.port)]);
    assert.equal((await fetch(proxyBase + opened.url)).status, 200);
    assert.equal(first.hits.playlist, 1);
    assert.equal(second.hits.playlist, 0);
    // El primero deja de servir: el proxy debe caer al segundo.
    first.server.close();
    const again = await fetch(proxyBase + opened.url);
    assert.equal(again.status, 200);
    await again.text();
    assert.equal(second.hits.playlist, 1);
    // Y quedarse con el segundo en los siguientes refrescos.
    assert.equal((await fetch(proxyBase + opened.url)).status, 200);
    assert.equal(second.hits.playlist, 2);
  } finally {
    proxy.close();
    first.server.close();
    second.server.close();
  }
});
function sequenceOf(playlist) {
  const m = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(playlist);
  return m ? Number(m[1]) : null;
}

function segmentsOf(playlist) {
  return playlist.split('\n').filter(line => line.indexOf('/xuper/live/') === 0);
}

function decodeSegment(line) {
  const b64 = line.split('/s/')[1].replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64, 'base64').toString('utf8');
}

test('live-stream: al cambiar de CDN la ventana conserva los segmentos y la secuencia no retrocede', async () => {
  const high = await startCdn({ sequence: 500 });
  const low = await startCdn({ sequence: 100 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(high.port), cdnEntry(low.port)]);
    const first = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(first), 500);
    assert.equal(segmentsOf(first).length, 2);
    // El CDN activo deja de servir: el proxy cae al otro, que numera en 100
    // y va dos segmentos por delante.
    high.state.status = 404;
    low.advance(2);
    const second = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(second), 500);
    assert.equal(segmentsOf(second).length, 4);
    assert.deepEqual(segmentsOf(second).map(decodeSegment), [
      'http://127.0.0.1:' + high.port + '/seg/0.ts?rd=0',
      'http://127.0.0.1:' + high.port + '/seg/1.ts?rd=1',
      'http://127.0.0.1:' + low.port + '/seg/2.ts?rd=2',
      'http://127.0.0.1:' + low.port + '/seg/3.ts?rd=3'
    ]);
    // Y sigue creciendo con el CDN nuevo: dos segmentos mas, numeros +1.
    low.advance(2);
    const third = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(third), 500);
    assert.equal(segmentsOf(third).length, 6);
    // El primer segmento de la ventana sigue siendo el mismo numero 500.
    assert.equal(decodeSegment(segmentsOf(third)[0]), 'http://127.0.0.1:' + high.port + '/seg/0.ts?rd=0');
  } finally {
    proxy.close();
    high.server.close();
    low.server.close();
  }
});

test('live-stream: un retroceso o salto en la numeracion del CDN no altera la secuencia propia', async () => {
  const cdn = await startCdn({ sequence: 14028 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    assert.equal(sequenceOf(await (await fetch(proxyBase + opened.url)).text()), 14028);
    // Retroceso pequeno del portal: el segmento nuevo es el 2 y recibe 14030.
    cdn.advance(2);
    cdn.state.sequence = 14027;
    assert.equal(sequenceOf(await (await fetch(proxyBase + opened.url)).text()), 14028);
    // Salto grande del portal: los numeros propios siguen +1.
    cdn.advance(2);
    cdn.state.sequence = 78107;
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(playlist), 14028);
    assert.equal(segmentsOf(playlist).length, 6);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: ventana propia de 12 segmentos (60 s) con secuencia +1 y segmentos viejos servidos', async () => {
  const cdn = await startCdn({ sequence: 1000, durations: [5.005, 5.005, 5.005, 5.005, 5.005, 5.005], count: 6 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    let playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(playlist), 1000);
    assert.equal(segmentsOf(playlist).length, 6);
    assert.match(playlist, /#EXT-X-TARGETDURATION:5\n/);
    // El CDN avanza 9 segmentos (45 s): la ventana se llena hasta 12 y
    // descarta los 3 mas viejos, como cualquier HLS en vivo.
    for (let step = 0; step < 9; step++) {
      cdn.advance(1);
      playlist = await (await fetch(proxyBase + opened.url)).text();
    }
    const segments = segmentsOf(playlist);
    assert.equal(segments.length, 12);
    assert.equal(sequenceOf(playlist), 1003);
    assert.match(playlist, /#EXTINF:5\.005, no desc\n/);
    // El CDN ya solo publica los segmentos 9..14, pero el proxy conserva y
    // sirve los 3..14: el mas viejo (3) responde completo.
    assert.equal(decodeSegment(segments[0]), 'http://127.0.0.1:' + cdn.port + '/seg/3.ts?rd=3');
    assert.equal(decodeSegment(segments[11]), 'http://127.0.0.1:' + cdn.port + '/seg/14.ts?rd=14');
    const oldest = await fetch(proxyBase + segments[0]);
    assert.equal(oldest.status, 200);
    assert.equal(Number(oldest.headers.get('content-length')), SEGMENT.length);
    assert.ok(Buffer.from(await oldest.arrayBuffer()).equals(SEGMENT));
    // Un salto grande de la secuencia del portal no rompe la numeracion propia.
    cdn.advance(1);
    cdn.state.sequence = 78107;
    playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(playlist), 1004);
    assert.equal(segmentsOf(playlist).length, 12);
    assert.equal(decodeSegment(segmentsOf(playlist)[11]), 'http://127.0.0.1:' + cdn.port + '/seg/15.ts?rd=15');
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: con #EXT-X-KEY en el manifiesto se mantiene la ventana propia y la clave se reescribe al proxy', async () => {
  const cdn = await startCdn({ sequence: 1000, count: 6, extraTags: ['#EXT-X-KEY:METHOD=AES-128,URI="http://cdn.example/key.bin"'] });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    let playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(sequenceOf(playlist), 1000);
    assert.equal(segmentsOf(playlist).length, 6);
    assert.match(playlist, /#EXT-X-KEY:METHOD=AES-128,URI="\/xuper\/live\/[0-9a-f]{24}\/s\/[A-Za-z0-9_-]+"/);
    assert.doesNotMatch(playlist, /cdn\.example/);
    // La clave aparece una sola vez aunque el CDN la repita en cada refresco.
    for (let step = 0; step < 9; step++) {
      cdn.advance(1);
      playlist = await (await fetch(proxyBase + opened.url)).text();
    }
    assert.equal(sequenceOf(playlist), 1003);
    assert.equal(segmentsOf(playlist).length, 12);
    assert.equal((playlist.match(/#EXT-X-KEY:/g) || []).length, 1);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: el segmento queda en cache tras pedirlo y el CDN se consulta una sola vez', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const oldest = segmentsOf(playlist)[0];
    const first = await fetch(proxyBase + oldest);
    assert.equal(first.status, 200);
    assert.ok(Buffer.from(await first.arrayBuffer()).equals(SEGMENT));
    const second = await fetch(proxyBase + oldest);
    assert.equal(second.status, 200);
    assert.ok(Buffer.from(await second.arrayBuffer()).equals(SEGMENT));
    const hitsOldest = cdn.hits.segmentUrls.filter(u => u.indexOf('/seg/0.ts') === 0).length;
    assert.equal(hitsOldest, 1);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: los segmentos que el CDN ya no lista salen de la ventana (evita 404 caducados)', async () => {
  const cdn = await startCdn({ sequence: 1000, count: 6 });
  const manager = createLiveStreamManager({ extrasTtlMs: 60 });
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    let playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(segmentsOf(playlist).length, 6);
    cdn.advance(1);
    playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(segmentsOf(playlist).length, 7);
    await new Promise(resolve => setTimeout(resolve, 120));
    playlist = await (await fetch(proxyBase + opened.url)).text();
    assert.equal(segmentsOf(playlist).length, 6);
    assert.equal(sequenceOf(playlist), 1001);
    assert.equal(decodeSegment(segmentsOf(playlist)[0]), 'http://127.0.0.1:' + cdn.port + '/seg/1.ts?rd=1');
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: el segmento en adelanto se comparte con el reproductor y el CDN se consulta una sola vez', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6, segmentDelayMs: 120 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const newest = segmentsOf(playlist).slice(-1)[0];
    assert.match(decodeSegment(newest), /\/seg\/5\.ts\?/);
    // El playlist ya disparo el adelanto del ultimo segmento: el reproductor
    // lo pide enseguida y lo recibe completo de esa misma descarga.
    const res = await fetch(proxyBase + newest);
    assert.equal(res.status, 200);
    assert.equal(Number(res.headers.get('content-length')), SEGMENT.length);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(SEGMENT));
    const hits = cdn.hits.segmentUrls.filter(u => u.indexOf('/seg/5.ts') === 0).length;
    assert.equal(hits, 1);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: dos reproductores del mismo segmento comparten una sola descarga al CDN', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6, segmentDelayMs: 120 });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const middle = segmentsOf(playlist)[2];
    const [a, b] = await Promise.all([fetch(proxyBase + middle), fetch(proxyBase + middle)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(Buffer.from(await a.arrayBuffer()).equals(SEGMENT));
    assert.ok(Buffer.from(await b.arrayBuffer()).equals(SEGMENT));
    const hits = cdn.hits.segmentUrls.filter(u => u.indexOf('/seg/2.ts') === 0).length;
    assert.equal(hits, 1);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: si el CDN falla un momento se sirve el ultimo playlist bueno en vez de 502', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6 });
  const manager = createLiveStreamManager({ playlistStaleMs: 2000 });
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const first = await (await fetch(proxyBase + opened.url)).text();
    cdn.state.status = 500;
    const res = await fetch(proxyBase + opened.url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), first);
    // El segmento de la ventana sigue disponible aunque el CDN del playlist falle.
    cdn.state.status = 200;
    const seg = await fetch(proxyBase + segmentsOf(first)[0]);
    assert.equal(seg.status, 200);
    assert.ok(Buffer.from(await seg.arrayBuffer()).equals(SEGMENT));
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: el playlist de respaldo caduca y entonces si se reporta el fallo', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6 });
  const manager = createLiveStreamManager({ playlistStaleMs: 80 });
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    assert.equal((await fetch(proxyBase + opened.url)).status, 200);
    cdn.state.status = 500;
    await new Promise(resolve => setTimeout(resolve, 150));
    const res = await fetch(proxyBase + opened.url);
    assert.equal(res.status, 404);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: un segmento grande se reparte en conexiones por rango y llega completo y en orden', async () => {
  const big = 2500000;
  const cdn = await startCdn({ sequence: 100, count: 6, segmentSize: big, ranges: true });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const target = segmentsOf(playlist)[2];
    const res = await fetch(proxyBase + target);
    assert.equal(res.status, 200);
    assert.equal(Number(res.headers.get('content-length')), big);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, big);
    assert.ok(body.equals(patternBuffer(big)), 'los bytes deben llegar en orden');
    // Sonda (primer trozo) + 3 conexiones extra en paralelo para este segmento.
    const rangesFor = u => cdn.hits.rangeUrls.filter(x => x.indexOf(u) === 0).length;
    assert.equal(rangesFor('/seg/2.ts'), 4);
    // Ya cacheado: otra peticion no vuelve a tocar el CDN.
    const again = await fetch(proxyBase + target);
    assert.equal(again.status, 200);
    assert.ok(Buffer.from(await again.arrayBuffer()).equals(body));
    assert.equal(rangesFor('/seg/2.ts'), 4);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: si el CDN ignora Range se sirve el segmento con una sola peticion', async () => {
  const big = 700000;
  const cdn = await startCdn({ sequence: 100, count: 6, segmentSize: big });
  const manager = createLiveStreamManager({});
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const target = segmentsOf(playlist)[1];
    const res = await fetch(proxyBase + target);
    assert.equal(res.status, 200);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, big);
    assert.ok(body.equals(patternBuffer(big)));
    assert.equal(cdn.hits.ranges, 0);
    const hits = cdn.hits.segmentUrls.filter(u => u.indexOf('/seg/1.ts') === 0).length;
    assert.equal(hits, 1);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});

test('live-stream: una sesion inactiva suelta la cache de segmentos (memoria)', async () => {
  const cdn = await startCdn({ sequence: 100, count: 6 });
  const manager = createLiveStreamManager({ gcIntervalMs: 20, sessionIdleCacheMs: 30 });
  const proxy = await startProxy(manager);
  try {
    const proxyBase = baseOf(proxy);
    const opened = await openLive(proxyBase, [cdnEntry(cdn.port)]);
    const playlist = await (await fetch(proxyBase + opened.url)).text();
    const oldest = segmentsOf(playlist)[0];
    const hitsFor = () => cdn.hits.segmentUrls.filter(u => u.indexOf('/seg/0.ts') === 0).length;
    const first = await fetch(proxyBase + oldest);
    assert.equal(first.status, 200);
    await first.arrayBuffer();
    assert.equal(hitsFor(), 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    const second = await fetch(proxyBase + oldest);
    assert.equal(second.status, 200);
    await second.arrayBuffer();
    assert.equal(hitsFor(), 2);
  } finally {
    proxy.close();
    cdn.server.close();
  }
});
