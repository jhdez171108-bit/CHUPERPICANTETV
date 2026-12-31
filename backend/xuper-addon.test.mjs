import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIVE_SID = 'a'.repeat(24);
const VOD_SID = 'b'.repeat(24);
const CHANNEL = { id: 'chuperpicante_cyx_93531158996778016', code: 'cyx_93531158996778016' };

// Catálogo de canales tal como lo entrega el portal (v6/getLiveData).
function liveCatalogFromDisk() {
  const rows = JSON.parse(fs.readFileSync(new URL('../data/channels.json', import.meta.url), 'utf8'));
  return rows.map(row => ({ channelCode: row.code, name: row.name, posterUrl: row.logo }));
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// Proxy Xuper simulado: responde los mismos sobres que xuper-proxy/server.js
// (API PortalCore local + firmador /xuper/live y /xuper/vod).
function createFakeXuper(options) {
  const calls = [];
  const state = { livePlaylistFails: 0 };
  const liveCatalog = options && options.liveCatalog ? options.liveCatalog : liveCatalogFromDisk();
  const shelves = {
    111: [
      { contentId: 'M1', name: 'Película Uno', contentType: 'movie', type: '1', posterUrl: 'https://img.example/public/images/m1.png', description: 'Una película', releaseTime: '2024-01-01', tags: 'Acción, Drama', score: 7.5 },
      { contentId: 'M2', name: 'Película Dos', contentType: 'movie', type: '1' },
      { contentId: 'T1', name: 'Serie Uno T1', contentType: 'teleplay', type: '0' },
      { contentId: 'M3', name: 'Película Tres', contentType: 'movie', type: '1' }
    ],
    222: [
      { contentId: 'M4', name: 'HBO Uno', contentType: 'movie', type: '1' },
      { contentId: 'M5', name: 'HBO Dos', contentType: 'movie', type: '1' }
    ],
    // columnas de las categorías (fila del portal): Acción y Comedia de series
    76275: [
      { contentId: 'M6', name: 'Acción Uno', contentType: 'movie', type: '1' },
      { contentId: 'M7', name: 'Acción Dos', contentType: 'movie', type: '1' }
    ],
    76262: [
      { contentId: 'T2', name: 'Comedia Serie', contentType: 'teleplay', type: '0' }
    ]
  };
  const items = {
    'M1|1': { contentId: 'M1', name: 'Película Uno', contentType: 'movie', type: '1', posterUrl: 'https://img.example/public/images/m1.png', description: 'Una película', releaseTime: '2024-01-01', duration: '01:30:00', tags: 'Acción, Drama' },
    'S1|0': {
      contentId: 'S1', name: 'Serie Uno T1', contentType: 'teleplay', type: '2', posterUrl: 'https://img.example/public/images/s1.png',
      sameSeasonSeriesList: [{ contentId: 'S1', seasonNumber: 1 }, { contentId: 'S2', seasonNumber: 2 }],
      simpleProgramList: [
        { contentId: 'EP_S1_2', name: 'Serie Uno T1_2', seriesNumber: 2 },
        { contentId: 'EP_S1_1', name: 'Serie Uno T1_1', seriesNumber: 1 }
      ]
    },
    'S2|0': {
      contentId: 'S2', name: 'Serie Uno T2', contentType: 'teleplay', type: '2',
      simpleProgramList: [{ contentId: 'EP_S2_1', name: 'Serie Uno T2_1', seriesNumber: 1 }]
    }
  };
  const ok = data => ({ returnCode: '0', errorMessage: '', data });
  const slb = {
    invalidTime: '600',
    cdn_list: [
      { tag: 'live', main_addr: 'http://cdn.example', url_list: [{ url: 'user_id=1&sign_type=cfl&client_ip=1.2.3.4&token=abc', sign_type: 'cfl' }] },
      { tag: 'vod', main_addr: 'http://vod.example', spared_addr: 'http://vod2.example', url_list: [{ url: 'app_id=x&sign_type=cfl&tag=free&expired=9999999999', sign_type: 'cfl', tag: 'free' }] }
    ]
  };

  const server = http.createServer(async (req, res) => {
    const body = req.method === 'POST' ? await readBody(req) : '';
    let json = {};
    try { json = body ? JSON.parse(body) : {}; } catch { json = {}; }
    calls.push({ method: req.method, url: req.url, body: json });

    const send = (status, value, type) => {
      if (type) { res.writeHead(status, { 'content-type': type }); return res.end(typeof value === 'string' ? value : JSON.stringify(value)); }
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };

    if (req.url === '/api/portalCore/v8/active') return send(200, ok({ userId: '1', userToken: 'tok', portalCodeList: [{ portalCode: 'masnew' }] }));
    if (req.url === '/api/portalCore/v4/startPlayLive') return send(200, ok({ channelCode: json.channelCode, liveAddressList: [{ playCode: 'pc_1', license: 'lic_1', quality: '1' }] }));
    if (req.url === '/api/portalCore/v14/getSlbInfo') return send(200, ok(slb));
    if (req.url === '/api/portalCore/v6/getLiveData') return send(200, ok({ channelList: liveCatalog, channelListTotalSize: liveCatalog.length }));
    if (req.url === '/api/portalCore/getNextColumns') return send(200, ok({ recommendList: [{ name: 'All', columnId: 111, assetList: [] }, { name: 'HBO Movie', columnId: 222, assetList: [] }] }));
    if (req.url === '/api/portalCore/v3/getShelveData') return send(200, ok({ columnId: json.columnId, totalSize: (shelves[json.columnId] || []).length, assetListTotalSize: (shelves[json.columnId] || []).length, assetList: shelves[json.columnId] || [], hasMore: false }));
    if (req.url === '/api/portalCore/v4/getItemData') return send(200, ok({ assetData: items[json.contentId + '|' + json.type] || null }));
    if (req.url === '/api/portalCore/v3/searchByName') return send(200, ok({ totalSize: 2, searchItemList: [{ itemList: [{ contentId: 'M9', name: 'Juego de prueba', contentType: 'movie' }, { contentId: 'S9', name: 'Juego serie', contentType: 'teleplay' }] }] }));
    if (req.url === '/api/portalCore/v10/startPlayVOD') return send(200, ok({ episodeList: [{ totalMovieList: [{ movieList: [{ contentId: 'TRACK_' + json.contentId, videoFormat: 'ts', encodeFormat: 'h265', quality: '720p', licenseList: [{ license: 'lic_track' }] }] }] }] }));
    if (req.url === '/xuper/live/openstream') return send(200, { ok: true, url: '/xuper/live/' + LIVE_SID + '/playlist.m3u8', seconds: 600 });
    if (req.url === '/xuper/vod/openstream') {
      if (json.hls !== true) return send(422, 'El portal solo ofrece este título en TS/H.265, que el reproductor web no decodifica.');
      return send(200, { ok: true, url: '/xuper/vod/' + VOD_SID + '/index.m3u8', kind: 'hls', seconds: 600, source: 'x' });
    }
    if (req.url === '/xuper/live/' + LIVE_SID + '/playlist.m3u8') {
      if (state.livePlaylistFails > 0) { state.livePlaylistFails--; return send(404, 'sesion vencida', 'text/plain'); }
      return send(200, '#EXTM3U\n#EXT-X-VERSION:3\n', 'application/vnd.apple.mpegurl');
    }
    return send(404, { error: 'not_found' });
  });
  return { server, calls, state };
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('addon Xuper: base URL segun el Host (red local http, tunel https)', async t => {
  const fake = createFakeXuper();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${fake.server.address().port}`;
  const port = await freePort();
  const entry = fileURLToPath(new URL('./xuper-addon.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', XUPER_ADDON_NO_PROXY: '1', XUPER_UPSTREAM_URL: fakeUrl, ADDON_BASE_URL: '' },
    stdio: 'ignore'
  });
  t.after(() => { child.kill('SIGTERM'); fake.server.close(); });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch { /* aún arrancando */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'el addon debe arrancar');
  const logoFor = async host => (await (await fetch(base + '/manifest.json', { headers: { 'x-forwarded-host': host } })).json()).logo;

  await t.test('IP de red local usa http', async () => {
    assert.equal(await logoFor('192.168.1.145:8787'), 'http://192.168.1.145:8787/logo.svg');
  });
  await t.test('host de tunel usa https', async () => {
    assert.equal(await logoFor('algo.trycloudflare.com'), 'https://algo.trycloudflare.com/logo.svg');
  });
});

test('addon Xuper: XUPER_HIDE_CHANNELS oculta canales del catálogo', async t => {
  const fake = createFakeXuper();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${fake.server.address().port}`;
  const port = await freePort();
  const entry = fileURLToPath(new URL('./xuper-addon.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', XUPER_ADDON_NO_PROXY: '1', XUPER_UPSTREAM_URL: fakeUrl, ADDON_BASE_URL: 'https://addon.example', XUPER_HIDE_CHANNELS: CHANNEL.code },
    stdio: 'ignore'
  });
  t.after(() => { child.kill('SIGTERM'); fake.server.close(); });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch { /* aún arrancando */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'el addon debe arrancar');
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.channelCount, 1033);
  const search = await (await fetch(base + '/catalog/tv/chuperpicantetv_live/search=ECDF.json')).json();
  // queda ECDF FHD, pero no el canal oculto
  assert.ok(search.metas.every(meta => meta.id !== CHANNEL.id));
  const sports = await (await fetch(base + '/catalog/tv/chuperpicantetv_live_deportes.json')).json();
  assert.ok(sports.metas.length > 0);
  assert.ok(sports.metas.every(meta => meta.id !== CHANNEL.id));
});

test('addon Xuper: catálogo, metadatos y reproducción de TV, películas y series', async t => {
  const fake = createFakeXuper();
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${fake.server.address().port}`;
  const port = await freePort();
  const entry = fileURLToPath(new URL('./xuper-addon.mjs', import.meta.url));
  const testChannels = path.join(os.tmpdir(), 'chuper-channels-test-' + process.pid + '-' + port + '.json');
  fs.copyFileSync(fileURLToPath(new URL('../data/channels.json', import.meta.url)), testChannels);
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', XUPER_ADDON_NO_PROXY: '1', XUPER_UPSTREAM_URL: fakeUrl, ADDON_BASE_URL: 'https://addon.example', XUPER_CHANNELS_PATH: testChannels },
    stdio: 'ignore'
  });
  t.after(() => { child.kill('SIGTERM'); fake.server.close(); try { fs.unlinkSync(testChannels); } catch { /* ya no está */ } });

  const base = `http://127.0.0.1:${port}`;
  const get = async path => {
    const response = await fetch(base + path);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* respuesta no JSON (playlist) */ }
    return { status: response.status, json, text, headers: response.headers };
  };
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch { /* aún arrancando */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'el addon debe arrancar');

  await t.test('manifiesto con TV, películas y series', async () => {
    const manifest = (await get('/manifest.json')).json;
    assert.equal(manifest.id, 'com.chuperpicantetv.live');
    assert.deepEqual(manifest.types, ['tv', 'movie', 'series']);
    assert.deepEqual(manifest.idPrefixes, ['chuperpicante_', 'chupervod_']);
    assert.deepEqual(manifest.resources, ['catalog', 'meta', 'stream']);
    const catalogIds = manifest.catalogs.map(c => c.id);
    assert.deepEqual(catalogIds.slice(0, 13), [
      'chuperpicantetv_live',
      'chuperpicantetv_live_deportes',
      'chuperpicantetv_live_noticias',
      'chuperpicantetv_live_peliculas',
      'chuperpicantetv_live_series',
      'chuperpicantetv_live_infantil',
      'chuperpicantetv_live_documentales',
      'chuperpicantetv_live_musica',
      'chuperpicantetv_live_24_7',
      'chuperpicantetv_live_religion',
      'chuperpicantetv_live_abiertos',
      'chuperpicantetv_live_otros',
      'chuperpicantetv_peliculas'
    ]);
    assert.ok(catalogIds.includes('chuperpicantetv_peliculas_estrenos'));
    assert.ok(catalogIds.includes('chuperpicantetv_peliculas_terror'));
    assert.ok(catalogIds.includes('chuperpicantetv_series'));
    assert.ok(catalogIds.includes('chuperpicantetv_series_comedia'));
    const liveCatalog = manifest.catalogs.find(c => c.id === 'chuperpicantetv_live');
    const liveGenreExtra = liveCatalog.extra.find(e => e.name === 'genre');
    assert.equal(liveGenreExtra.options.length, 11);
    assert.ok(liveGenreExtra.options.includes('Deportes'));
    const sportsCatalog = manifest.catalogs.find(c => c.id === 'chuperpicantetv_live_deportes');
    assert.equal(sportsCatalog.type, 'tv');
    assert.match(sportsCatalog.name, /Deportes$/);
    const movieCatalog = manifest.catalogs.find(c => c.id === 'chuperpicantetv_peliculas');
    const genreExtra = movieCatalog.extra.find(e => e.name === 'genre');
    assert.deepEqual(genreExtra.options, ['HBO Movie']);
    const actionCatalog = manifest.catalogs.find(c => c.id === 'chuperpicantetv_peliculas_accion');
    assert.equal(actionCatalog.type, 'movie');
    assert.ok(actionCatalog.name.endsWith('Películas · Acción'));
    assert.equal(actionCatalog.extra.some(e => e.name === 'genre'), false);
  });

  await t.test('catálogo TV paginado y con búsqueda', async () => {
    const page = await get('/catalog/tv/chuperpicantetv_live.json');
    assert.equal(page.json.metas.length, 100);
    assert.equal(page.json.metas[0].type, 'tv');
    assert.ok(page.json.metas[0].poster.startsWith('https://addon.example/xuper/image?url='));
    const search = await get('/catalog/tv/chuperpicantetv_live/search=' + encodeURIComponent('A&E').replace('&', '%26') + '.json');
    assert.ok(search.json.metas.length > 0);
    assert.ok(search.json.metas.every(meta => meta.name.toLowerCase().includes('a&e')));
  });

  await t.test('catálogo TV por categorías (catálogo propio y filtro genre)', async () => {
    const sports = await get('/catalog/tv/chuperpicantetv_live_deportes.json');
    assert.equal(sports.status, 200);
    assert.ok(sports.json.metas.length > 0);
    assert.ok(sports.json.metas.every(meta => meta.genres[0] === 'Deportes'));
    assert.ok(sports.json.metas.some(meta => meta.id === CHANNEL.id), 'ECDF debe estar en Deportes');
    const names = sports.json.metas.map(meta => meta.name);
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' })));

    const filtered = await get('/catalog/tv/chuperpicantetv_live/genre=' + encodeURIComponent('Deportes') + '.json');
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.json.metas.map(meta => meta.id), sports.json.metas.map(meta => meta.id));

    const kids = await get('/catalog/tv/chuperpicantetv_live_infantil/search=' + encodeURIComponent('disney') + '.json');
    assert.equal(kids.status, 200);
    assert.ok(kids.json.metas.length > 0);
    assert.ok(kids.json.metas.every(meta => meta.name.toLowerCase().includes('disney') && meta.genres[0] === 'Infantil'));

    assert.equal((await get('/catalog/tv/chuperpicantetv_live_inexistente.json')).status, 404);
  });

  await t.test('stream TV en vivo: señal, CDN y firmador', async () => {
    const stream = await get('/stream/tv/' + CHANNEL.id + '.json');
    assert.equal(stream.status, 200);
    assert.equal(stream.json.streams.length, 1);
    assert.equal(stream.json.streams[0].url, 'https://addon.example/xuper/live/ch/' + CHANNEL.code + '/playlist.m3u8');
    const open = fake.calls.find(call => call.url === '/xuper/live/openstream');
    assert.equal(open.body.channelCode, CHANNEL.code);
    assert.equal(open.body.playCode, 'pc_1');
    assert.equal(open.body.license, 'lic_1');
    assert.equal(open.body.cdns[0].host, 'cdn.example');
    assert.equal(open.body.cdns[0].scheme, 'http');
  });

  await t.test('URL estable del canal sirve el playlist del firmador', async () => {
    const playlist = await get('/xuper/live/ch/' + CHANNEL.code + '/playlist.m3u8');
    assert.equal(playlist.status, 200);
    assert.ok(playlist.text.startsWith('#EXTM3U'));
    assert.equal(playlist.headers.get('access-control-allow-origin'), '*');
  });

  await t.test('URL estable del canal reabre la sesion si el firmador la perdio', async () => {
    const opensBefore = fake.calls.filter(call => call.url === '/xuper/live/openstream').length;
    fake.state.livePlaylistFails = 1;
    const playlist = await get('/xuper/live/ch/' + CHANNEL.code + '/playlist.m3u8');
    assert.equal(playlist.status, 200);
    assert.ok(playlist.text.startsWith('#EXTM3U'));
    const opensAfter = fake.calls.filter(call => call.url === '/xuper/live/openstream').length;
    assert.equal(opensAfter, opensBefore + 1);
  });

  await t.test('proxy inverso /xuper/* hacia el firmador', async () => {
    const playlist = await get('/xuper/live/' + LIVE_SID + '/playlist.m3u8');
    assert.equal(playlist.status, 200);
    assert.ok(playlist.text.startsWith('#EXTM3U'));
    assert.equal(playlist.headers.get('access-control-allow-origin'), '*');
    assert.equal((await fetch(base + '/xuper/live/' + LIVE_SID + '/playlist.m3u8', { method: 'HEAD' })).status, 200);
  });

  await t.test('catálogo de películas: fila All filtrada, género y búsqueda', async () => {
    const list = await get('/catalog/movie/chuperpicantetv_peliculas.json');
    assert.deepEqual(list.json.metas.map(m => m.id), ['chupervod_m_M1', 'chupervod_m_M2', 'chupervod_m_M3']);
    assert.ok(list.json.metas.every(m => m.type === 'movie'));
    const next = await get('/catalog/movie/chuperpicantetv_peliculas/skip=2.json');
    assert.deepEqual(next.json.metas.map(m => m.id), ['chupervod_m_M3']);
    const genre = await get('/catalog/movie/chuperpicantetv_peliculas/genre=' + encodeURIComponent('HBO Movie') + '.json');
    assert.deepEqual(genre.json.metas.map(m => m.id), ['chupervod_m_M4', 'chupervod_m_M5']);
    const search = await get('/catalog/movie/chuperpicantetv_peliculas/search=juego.json');
    assert.deepEqual(search.json.metas.map(m => m.id), ['chupervod_m_M9']);
  });

  await t.test('catálogo por categoría: usa la columna de la fila del portal', async () => {
    const action = await get('/catalog/movie/chuperpicantetv_peliculas_accion.json');
    assert.equal(action.status, 200);
    assert.deepEqual(action.json.metas.map(m => m.id), ['chupervod_m_M6', 'chupervod_m_M7']);
    assert.ok(action.json.metas.every(m => m.type === 'movie'));
    const comedy = await get('/catalog/series/chuperpicantetv_series_comedia.json');
    assert.equal(comedy.status, 200);
    assert.deepEqual(comedy.json.metas.map(m => m.id), ['chupervod_s_T2']);
    assert.equal((await get('/catalog/movie/chuperpicantetv_peliculas_otra.json')).status, 404);
  });

  await t.test('catálogo de series: filtra fichas teleplay de la fila', async () => {
    const list = await get('/catalog/series/chuperpicantetv_series.json');
    assert.deepEqual(list.json.metas.map(m => m.id), ['chupervod_s_T1']);
    assert.equal(list.json.metas[0].type, 'series');
  });

  await t.test('meta de película con póster por el proxy de imágenes', async () => {
    const meta = (await get('/meta/movie/chupervod_m_M1.json')).json.meta;
    assert.equal(meta.id, 'chupervod_m_M1');
    assert.equal(meta.type, 'movie');
    assert.equal(meta.name, 'Película Uno');
    assert.equal(meta.poster, 'https://addon.example/xuper/image?url=' + encodeURIComponent('https://img.example/public/images/m1.png') + '&w=300&h=450');
    assert.deepEqual(meta.genres, ['Acción', 'Drama']);
    assert.equal((await get('/meta/movie/chupervod_m_NOPE.json')).status, 404);
  });

  await t.test('stream de película: pistas VOD y copia HLS', async () => {
    const stream = await get('/stream/movie/chupervod_m_M1.json');
    assert.equal(stream.json.streams.length, 1);
    assert.equal(stream.json.streams[0].url, 'https://addon.example/xuper/vod/' + VOD_SID + '/index.m3u8');
    const play = fake.calls.find(call => call.url === '/api/portalCore/v10/startPlayVOD');
    assert.equal(play.body.contentId, 'M1');
    assert.equal(play.body.seriesContentId, '');
    const opens = fake.calls.filter(call => call.url === '/xuper/vod/openstream');
    assert.deepEqual(opens.map(call => call.body.hls), [false, true]);
    assert.equal(opens[0].body.copies[0].url, 'http://vod.example/vod/TRACK_M1_media.ts');
    assert.equal(opens[0].body.copies[0].license, 'lic_track');
  });

  await t.test('meta de serie con temporadas y episodios', async () => {
    const meta = (await get('/meta/series/chupervod_s_S1.json')).json.meta;
    assert.equal(meta.type, 'series');
    assert.deepEqual(meta.videos.map(v => [v.season, v.episode, v.id]), [
      [1, 1, 'chupervod_s_S1:1:1'],
      [1, 2, 'chupervod_s_S1:1:2'],
      [2, 1, 'chupervod_s_S1:2:1']
    ]);
    const itemCalls = fake.calls.filter(call => call.url === '/api/portalCore/v4/getItemData' && ['S1', 'S2'].includes(call.body.contentId));
    assert.ok(itemCalls.length >= 2);
    assert.ok(itemCalls.every(call => call.body.type === '0'), 'las fichas de serie se piden con type 0');
  });

  await t.test('stream de serie: resuelve el episodio de la temporada', async () => {
    const stream = await get('/stream/series/' + encodeURIComponent('chupervod_s_S1:2:1') + '.json');
    assert.equal(stream.json.streams.length, 1);
    assert.equal(stream.json.streams[0].url, 'https://addon.example/xuper/vod/' + VOD_SID + '/index.m3u8');
    const plays = fake.calls.filter(call => call.url === '/api/portalCore/v10/startPlayVOD');
    const episodeCall = plays.find(call => call.body.contentId === 'EP_S2_1');
    assert.ok(episodeCall, 'debe pedir el episodio real de la temporada 2');
    assert.equal(episodeCall.body.seriesContentId, 'S2');
  });

  await t.test('canal desconocido devuelve lista vacía', async () => {
    const stream = await get('/stream/tv/chuperpicante_no_existe.json');
    assert.equal(stream.status, 200);
    assert.deepEqual(stream.json.streams, []);
  });
});

test('addon Xuper: la lista de canales se actualiza con el catálogo vigente del portal', async t => {
  const fresh = [];
  for (let i = 0; i < 60; i++) fresh.push({ channelCode: 'cyx_NUEVO' + i, name: 'Canal Nuevo ' + i, posterUrl: 'https://img.example/n' + i + '.png' });
  fresh[0] = { channelCode: 'cyx_B5C85616AD2DC7C6D66A83E3', name: 'GH VIP S9 HD', posterUrl: 'https://img.example/gh.png' };
  const fake = createFakeXuper({ liveCatalog: fresh });
  await new Promise(resolve => fake.server.listen(0, '127.0.0.1', resolve));
  const fakeUrl = 'http://127.0.0.1:' + fake.server.address().port;
  const port = await freePort();
  const tmpChannels = path.join(os.tmpdir(), 'chuper-channels-refresh-' + process.pid + '-' + port + '.json');
  fs.writeFileSync(tmpChannels, JSON.stringify([{ code: 'cyx_VIEJO', name: 'Canal Viejo', logo: 'https://img.example/v.png' }]) + '\n', 'utf8');
  const entry = fileURLToPath(new URL('./xuper-addon.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', XUPER_ADDON_NO_PROXY: '1', XUPER_UPSTREAM_URL: fakeUrl, ADDON_BASE_URL: '', XUPER_CHANNELS_PATH: tmpChannels, XUPER_CHANNELS_REFRESH_MS: '100' },
    stdio: 'ignore'
  });
  t.after(() => { child.kill('SIGTERM'); fake.server.close(); try { fs.unlinkSync(tmpChannels); } catch { /* ya no está */ } });
  const base = 'http://127.0.0.1:' + port;
  let first = null;
  for (let i = 0; i < 80 && !first; i++) {
    try {
      const page = await (await fetch(base + '/catalog/tv/chuperpicantetv_live.json')).json();
      if (page.metas && page.metas[0] && page.metas[0].name === 'GH VIP S9 HD') first = page.metas[0];
    } catch { /* aún arrancando */ }
    if (!first) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(first, 'el catálogo debe mostrar el canal nuevo del portal');
  const saved = JSON.parse(fs.readFileSync(tmpChannels, 'utf8'));
  assert.equal(saved.length, 60);
  assert.equal(saved[0].code, 'cyx_B5C85616AD2DC7C6D66A83E3');
  assert.equal(saved[0].logo, 'https://img.example/gh.png');
  assert.ok(!saved.some(row => row.code === 'cyx_VIEJO'));
});
test('xuper-upstream: vodCdnsFromSlb acepta espejos no cfl y deja los cfl primero', async () => {
  const { vodCdnsFromSlb } = await import('./xuper-upstream.mjs');
  const slb = {
    cdn_list: [
      { tag: 'vod', main_addr: 'uefy.example', spared_addr: 'ycsf.example', url_list: [{ tag: 'free', url: 'a=1&sign_type=cs' }] },
      { tag: 'vod', main_addr: 'deuw.example', spared_addr: 'deuw.example', url_list: [{ tag: 'free', url: 'b=2&sign_type=goog' }] },
      { tag: 'vod', main_addr: 'http://yuwc.example', spared_addr: 'http://yuwc.example', url_list: [{ tag: 'free', url: 'c=3&sign_type=cfl' }] },
      { tag: 'live', main_addr: 'otro.example', url_list: [{ tag: 'free', url: 'd=4&sign_type=cfl' }] }
    ]
  };
  const cdns = vodCdnsFromSlb(slb);
  assert.equal(cdns.length, 3);
  assert.equal(cdns[0].auth, 'c=3&sign_type=cfl');
  assert.deepEqual(cdns[0].bases, ['http://yuwc.example']);
  assert.equal(cdns[1].auth, 'a=1&sign_type=cs');
  assert.deepEqual(cdns[1].bases, ['https://uefy.example', 'https://ycsf.example']);
  assert.equal(cdns[2].auth, 'b=2&sign_type=goog');
  assert.deepEqual(cdns[2].bases, ['https://deuw.example']);
});