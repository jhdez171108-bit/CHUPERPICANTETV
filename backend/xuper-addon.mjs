/**
 * Addon Stremio CHUPERPICANTETV con reproducción real (TV en vivo, películas
 * y series) usando el proxy Xuper local.
 *
 * Un solo proceso público:
 *   - /manifest.json, /catalog/..., /meta/..., /stream/... (protocolo Stremio)
 *   - /xuper/...  → proxy inverso a xuper-proxy/server.js (playlists, segmentos,
 *     portadas y gateway VOD firmados por el proxy).
 *
 * El proxy Xuper se arranca como hijo en 127.0.0.1:XUPER_PROXY_PORT (8788) y
 * conserva en memoria la sesión, licencias y tokens del CDN. El addon solo
 * pide la señal al proxy y devuelve la URL pública del firmador.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createXuperResolver, parseDurationSeconds } from './xuper-upstream.mjs';
import { LIVE_CATEGORIES, categoryKeyForChannel } from './channel-categories.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const channelsPath = process.env.XUPER_CHANNELS_PATH
  ? path.resolve(process.env.XUPER_CHANNELS_PATH)
  : path.join(root, 'data', 'channels.json');
const CHANNELS_REFRESH_MS = Math.max(50, Number(process.env.XUPER_CHANNELS_REFRESH_MS) || 6 * 60 * 60 * 1000);
// Canales que se ocultan del catálogo aunque el portal los siga publicando
// (códigos separados por coma en XUPER_HIDE_CHANNELS).
const HIDDEN_CHANNELS = new Set(String(process.env.XUPER_HIDE_CHANNELS || '')
  .split(',').map(code => code.trim()).filter(Boolean));

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PROXY_PORT = Number(process.env.XUPER_PROXY_PORT || 8788);
const PROXY_URL = String(process.env.XUPER_UPSTREAM_URL || ('http://127.0.0.1:' + PROXY_PORT)).replace(/\/$/, '');
const BASE_URL_OVERRIDE = String(process.env.ADDON_BASE_URL || '').replace(/\/$/, '');

const ADDON_ID = 'com.chuperpicantetv.live';
const ADDON_VERSION = '2.0.14';
const LIVE_CATALOG_ID = 'chuperpicantetv_live';
const LIVE_CATEGORY_PREFIX = LIVE_CATALOG_ID + '_';
const PREFIX_LIVE = 'chuperpicante_';
const PREFIX_MOVIE = 'chupervod_m_';
const PREFIX_SERIES = 'chupervod_s_';
const CATALOG_PAGE = 50;
const TV_CATALOG_PAGE = 100;
// El portal identifica las fichas de serie con type '0' en v4/getItemData
// (las películas van con '1').
const SERIES_ITEM_TYPE = '0';
const MOVIE_ITEM_TYPE = '1';

// Catálogos VOD: cada uno se alimenta de la pestaña equivalente del catálogo
// Xuper. La fila «All/Todos» da el listado completo; `genre` elige otra fila.
const VOD_CATALOGS = [
  { type: 'movie', id: 'chuperpicantetv_peliculas', name: 'CHUPERPICANTETV · Películas', tab: 'movies', contentType: 'movie', portalType: '1' },
  { type: 'series', id: 'chuperpicantetv_series', name: 'CHUPERPICANTETV · Series', tab: 'series', contentType: 'teleplay', portalType: '0' }
];

// Categorías del catálogo VOD: cada una es un catálogo propio en el manifest
// (igual que las categorías de canales en vivo) alimentado por una fila del
// portal, que ya viene ordenada por lo más nuevo. `row` es el nombre de la
// fila y `columnId` su número, que queda de respaldo si el portal la renombra.
const VOD_CATEGORIES = [
  // Películas
  { type: 'movie', id: 'chuperpicantetv_peliculas_estrenos', name: 'Películas · Estrenos', row: '2026', columnId: 76264 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_cine', name: 'Películas · Estrenos de cine', row: '2026 Peliculas teatrales', columnId: 79105 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_accion', name: 'Películas · Acción', row: 'Acción', columnId: 76275 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_comedia', name: 'Películas · Comedia', row: 'Comedia', columnId: 76274 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_terror', name: 'Películas · Terror', row: 'Horror', columnId: 76273 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_suspenso', name: 'Películas · Suspenso', row: 'Suspenso', columnId: 76283 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_crimen', name: 'Películas · Crimen', row: 'Crimen', columnId: 76272 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_ciencia_ficcion', name: 'Películas · Ciencia ficción', row: 'Ciencia ficción', columnId: 76286 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_aventuras', name: 'Películas · Aventuras', row: 'Aventuras', columnId: 76288 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_romantico', name: 'Películas · Romántico', row: 'Romántico', columnId: 76282 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_familia', name: 'Películas · Familia', row: 'Familia', columnId: 76277 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_fantasia', name: 'Películas · Fantasía', row: 'Fantastico', columnId: 76278 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_documental', name: 'Películas · Documental', row: 'Documental', columnId: 88832 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_hbo', name: 'Películas · HBO', row: 'HBO Movie', columnId: 76266 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_prime', name: 'Películas · Prime Video', row: 'Prime Video Movie', columnId: 76267 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_apple', name: 'Películas · Apple TV+', row: 'Apple TV+ Movie', columnId: 76268 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_paramount', name: 'Películas · Paramount+', row: 'Paramount + Movie', columnId: 83893 },
  { type: 'movie', id: 'chuperpicantetv_peliculas_hulu', name: 'Películas · Hulu', row: 'Hulu Movie', columnId: 76270 },
  // Series
  { type: 'series', id: 'chuperpicantetv_series_estrenos', name: 'Series · Estrenos', row: '2026', columnId: 76237 },
  { type: 'series', id: 'chuperpicantetv_series_drama', name: 'Series · Drama', row: 'Drama', columnId: 76245 },
  { type: 'series', id: 'chuperpicantetv_series_comedia', name: 'Series · Comedia', row: 'Comedia', columnId: 76262 },
  { type: 'series', id: 'chuperpicantetv_series_terror', name: 'Series · Terror', row: 'Horror', columnId: 76260 },
  { type: 'series', id: 'chuperpicantetv_series_suspenso', name: 'Series · Suspenso', row: 'Suspenso', columnId: 76252 },
  { type: 'series', id: 'chuperpicantetv_series_crimen', name: 'Series · Crimen', row: 'Crimen', columnId: 76259 },
  { type: 'series', id: 'chuperpicantetv_series_misterio', name: 'Series · Misterio', row: 'Misterio', columnId: 76248 },
  { type: 'series', id: 'chuperpicantetv_series_ciencia_ficcion', name: 'Series · Ciencia ficción', row: 'Ciencia ficción', columnId: 76258 },
  { type: 'series', id: 'chuperpicantetv_series_romantico', name: 'Series · Romántico', row: 'Romántico', columnId: 76251 },
  { type: 'series', id: 'chuperpicantetv_series_familia', name: 'Series · Familia', row: 'Familia', columnId: 76254 },
  { type: 'series', id: 'chuperpicantetv_series_telenovelas', name: 'Series · Telenovelas', row: 'Telenovelas', columnId: 76236 },
  { type: 'series', id: 'chuperpicantetv_series_coreano', name: 'Series · Drama Coreano', row: 'Drama Coreano', columnId: 79106 },
  { type: 'series', id: 'chuperpicantetv_series_turquia', name: 'Series · Serie Turquía', row: 'Serie Turquía', columnId: 84219 },
  { type: 'series', id: 'chuperpicantetv_series_documental', name: 'Series · Documental', row: 'Documental', columnId: 88831 },
  { type: 'series', id: 'chuperpicantetv_series_reality', name: 'Series · Reality', row: 'Reality-TV', columnId: 76239 },
  { type: 'series', id: 'chuperpicantetv_series_hbo', name: 'Series · HBO', row: 'HBO Series', columnId: 76243 },
  { type: 'series', id: 'chuperpicantetv_series_prime', name: 'Series · Prime Video', row: 'Prime Video Series', columnId: 76238 },
  { type: 'series', id: 'chuperpicantetv_series_apple', name: 'Series · Apple TV+', row: 'Apple TV+ Series', columnId: 83897 },
  { type: 'series', id: 'chuperpicantetv_series_paramount', name: 'Series · Paramount+', row: 'Paramount + Series', columnId: 83899 },
  { type: 'series', id: 'chuperpicantetv_series_hulu', name: 'Series · Hulu', row: 'Hulu Series', columnId: 83898 }
];

function vodCategoryDef(category) {
  const isSeries = category.type === 'series';
  return {
    type: category.type,
    id: category.id,
    name: 'CHUPERPICANTETV · ' + category.name,
    tab: isSeries ? 'series' : 'movies',
    contentType: isSeries ? 'teleplay' : 'movie',
    portalType: isSeries ? '0' : '1',
    row: category.row,
    columnId: category.columnId
  };
}

// Orden del manifest: Películas, sus categorías, Series y las suyas.
const VOD_ALL = [
  VOD_CATALOGS[0],
  ...VOD_CATEGORIES.filter(c => c.type === 'movie').map(vodCategoryDef),
  VOD_CATALOGS[1],
  ...VOD_CATEGORIES.filter(c => c.type === 'series').map(vodCategoryDef)
];
const catalogsById = new Map(VOD_ALL.map(def => [def.type + ':' + def.id, def]));

const resolver = createXuperResolver({ baseUrl: PROXY_URL, logger: message => console.log(message) });

let channels = [];
let channelsById = new Map();
let channelsByCategory = new Map();
indexChannels(readChannels());

// Agrupa los canales por categoria (el portal no las trae): cada canal cae en
// una sola y dentro de cada categoria se ordena por nombre para encontrar
// facil. «Todos» conserva el orden del portal.
function indexChannels(rows) {
  channels = HIDDEN_CHANNELS.size ? rows.filter(channel => !HIDDEN_CHANNELS.has(channel.code)) : rows;
  channelsById = new Map(channels.map(channel => [makeChannelId(channel.code), channel]));
  const groups = new Map(LIVE_CATEGORIES.map(category => [category.key, []]));
  for (const channel of channels) {
    const key = categoryKeyForChannel(channel.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(channel);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  }
  channelsByCategory = groups;
}

function normalizeLabel(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function categoryForCatalogId(catalogId) {
  if (!String(catalogId || '').startsWith(LIVE_CATEGORY_PREFIX)) return null;
  const key = catalogId.slice(LIVE_CATEGORY_PREFIX.length);
  return LIVE_CATEGORIES.find(category => category.key === key) || null;
}

function categoryKeyForGenre(genre) {
  const wanted = normalizeLabel(genre);
  if (!wanted) return '';
  const found = LIVE_CATEGORIES.find(category => normalizeLabel(category.label) === wanted || category.key === wanted);
  return found ? found.key : '';
}

function channelDescription(channel) {
  const key = categoryKeyForChannel(channel.name);
  const category = LIVE_CATEGORIES.find(item => item.key === key);
  return 'Canal de televisión en vivo' + (category && category.key !== 'otros' ? ' · ' + category.label : '');
}

const tabCache = new Map();
const genreCache = new Map();
const listCache = new Map();
const searchCache = new Map();
const streamCache = new Map();
const CACHE_LIMIT = 600;

function readChannels() {
  const rows = JSON.parse(fs.readFileSync(channelsPath, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('data/channels.json debe ser un arreglo');
  return rows.filter(c => c && typeof c.code === 'string' && typeof c.name === 'string');
}

function makeChannelId(code) {
  return PREFIX_LIVE + String(code).replace(/[^A-Za-z0-9_-]/g, '_');
}

// La lista de canales en vivo se refresca con el catálogo vigente del portal
// (v6/getLiveData a través del proxy): entran los canales nuevos y los que
// Xuper retira (p. ej. La Granja VIP 2 HD) dejan de aparecer en el catálogo.
function catalogChannelRows(list) {
  const rows = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry) continue;
    const code = String(entry.channelCode || '').trim();
    const name = String(entry.name || '').trim();
    if (!code || !name || seen.has(code)) continue;
    seen.add(code);
    const poster = Array.isArray(entry.posterList) && entry.posterList[0] && entry.posterList[0].fileUrl ? entry.posterList[0].fileUrl : '';
    const logo = String(entry.posterUrl || poster || '').trim();
    rows.push(stripUndefined({ code, name, logo }));
  }
  return rows;
}

async function refreshChannels() {
  try {
    const response = await fetch(PROXY_URL + '/api/portalCore/v6/getLiveData', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ columnId: 76182, pageNum: 1, pageSize: 3000 }),
      signal: AbortSignal.timeout(30000)
    });
    const envelope = await response.json().catch(() => null);
    const list = envelope && envelope.data && Array.isArray(envelope.data.channelList) ? envelope.data.channelList : [];
    const rows = catalogChannelRows(list);
    if (rows.length < 50) return false;
    const visible = HIDDEN_CHANNELS.size ? rows.filter(channel => !HIDDEN_CHANNELS.has(channel.code)) : rows;
    const serialized = JSON.stringify(rows);
    if (JSON.stringify(visible) === JSON.stringify(channels)) return true;
    const temp = channelsPath + '.tmp';
    fs.writeFileSync(temp, serialized + '\n', 'utf8');
    fs.renameSync(temp, channelsPath);
    indexChannels(rows);
    console.log('[xuper-addon] lista de canales actualizada desde el portal: ' + rows.length + ' canales');
    return true;
  } catch (error) {
    console.log('[xuper-addon] no se pudo actualizar la lista de canales: ' + (error && error.message ? error.message : 'error'));
    return false;
  }
}

function scheduleChannelRefresh(delayMs) {
  const timer = setTimeout(async () => {
    const ok = await refreshChannels();
    scheduleChannelRefresh(ok ? CHANNELS_REFRESH_MS : 60 * 1000);
  }, delayMs);
  timer.unref();
}

function safeDecode(value) {
  try { return decodeURIComponent(String(value || '')); } catch { return String(value || ''); }
}

function stripUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function splitList(value) {
  return String(value || '').split(',').map(part => part.trim()).filter(Boolean);
}

function remember(cache, key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
}

function baseFromRequest(req) {
  if (BASE_URL_OVERRIDE) return BASE_URL_OVERRIDE;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || ('127.0.0.1:' + PORT)).split(',')[0].trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  // Red local (LAN) y loopback van por http; el resto (tuneles) por https.
  const localHost = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i.test(host);
  const proto = forwardedProto || (localHost ? 'http' : 'https');
  return proto + '://' + host;
}

function imageUrl(base, posterUrl, width, height) {
  if (!posterUrl || !/^https:\/\//i.test(String(posterUrl))) return '';
  return base + '/xuper/image?url=' + encodeURIComponent(posterUrl) + '&w=' + width + '&h=' + height;
}

/* ------------------------------------------------------------------ */
/* Catálogo Xuper (pestañas, filas, fichas, búsqueda)                   */
/* ------------------------------------------------------------------ */

async function tabRows(tab) {
  const cached = tabCache.get(tab);
  if (cached && cached.expiresAt > Date.now()) return cached.rows;
  const rows = await resolver.getTab(tab);
  remember(tabCache, tab, { rows, expiresAt: Date.now() + 10 * 60 * 1000 });
  return rows;
}

async function genresForTab(tab) {
  const cached = genreCache.get(tab);
  if (cached && cached.expiresAt > Date.now()) return cached.genres;
  let genres = [];
  try {
    const rows = await withTimeout(tabRows(tab), 6000, []);
    genres = rows
      .filter(row => row && row.columnId && row.name && !/^(all|todas|todos)$/i.test(String(row.name).trim()))
      .map(row => String(row.name).trim())
      .slice(0, 40);
  } catch { genres = []; }
  remember(genreCache, tab, { genres, expiresAt: Date.now() + 30 * 60 * 1000 });
  return genres;
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })
  ]);
}

async function columnForCatalog(def, genre) {
  const rows = await tabRows(def.tab);
  const usable = rows.filter(row => row && row.columnId);
  if (genre) {
    const wanted = normalizeLabel(genre);
    const match = usable.find(row => normalizeLabel(row.name) === wanted)
      || usable.find(row => normalizeLabel(row.alias) === wanted);
    if (match) return Number(match.columnId);
    // Si el portal renombró la fila, la categoría conserva su columna conocida.
    return def.columnId ? Number(def.columnId) : 0;
  }
  const all = usable.find(row => /^(all|todas|todos)$/i.test(String(row.name || '').trim()));
  if (all) return Number(all.columnId);
  const first = usable.find(row => Array.isArray(row.assetList) && row.assetList.length);
  return first ? Number(first.columnId) : 0;
}

// Lista filtrada y paginada estable: acumula páginas del portal y entrega
// exactamente a partir de `skip`, aunque la fila mezcle películas y series.
async function catalogItems(columnId, contentType, skip, limit) {
  const key = columnId + '|' + contentType;
  let entry = listCache.get(key);
  if (!entry || Date.now() - entry.fetchedAt > 5 * 60 * 1000) {
    entry = { items: [], nextPage: 1, hasMore: true, fetchedAt: Date.now() };
    remember(listCache, key, entry);
  }
  const seen = entry.seen || (entry.seen = new Set(entry.items.map(item => item.contentId)));
  while (entry.items.length < skip + limit && entry.hasMore) {
    const page = await resolver.getShelve(columnId, entry.nextPage, 100);
    entry.nextPage += 1;
    if (!page.assetList.length || !page.hasMore) entry.hasMore = false;
    for (const asset of page.assetList) {
      if (!asset || !asset.contentId || seen.has(asset.contentId)) continue;
      if (contentType && asset.contentType !== contentType) continue;
      seen.add(asset.contentId);
      entry.items.push(asset);
    }
  }
  return entry.items.slice(skip, skip + limit);
}

async function searchItems(query, contentType, skip, limit) {
  const key = (String(query).toLowerCase() + '|' + contentType).slice(0, 200);
  let entry = searchCache.get(key);
  if (!entry || Date.now() - entry.fetchedAt > 3 * 60 * 1000) {
    entry = { items: [], seen: new Set(), nextPage: 1, total: Infinity, fetchedAt: Date.now() };
    remember(searchCache, key, entry);
  }
  const PAGE = 50;
  while (entry.items.length < skip + limit && entry.nextPage <= 10) {
    if (entry.nextPage > 1 && (entry.nextPage - 1) * PAGE >= entry.total) break;
    const page = await resolver.search(query, entry.nextPage, PAGE);
    entry.nextPage += 1;
    entry.total = page.totalSize;
    if (!page.items.length) break;
    for (const item of page.items) {
      if (!item || !item.contentId || entry.seen.has(item.contentId)) continue;
      if (contentType && item.contentType !== contentType) continue;
      entry.seen.add(item.contentId);
      entry.items.push(item);
    }
  }
  return entry.items.slice(skip, skip + limit);
}

function catalogMeta(def, asset, base) {
  if (!asset || !asset.contentId) return null;
  const isSeries = def.type === 'series';
  const poster = imageUrl(base, asset.posterUrl, 300, 450);
  return stripUndefined({
    id: (isSeries ? PREFIX_SERIES : PREFIX_MOVIE) + asset.contentId,
    type: def.type,
    name: String(asset.name || 'Sin título'),
    poster,
    releaseInfo: asset.releaseTime ? String(asset.releaseTime).slice(0, 4) : undefined,
    description: asset.description ? String(asset.description).slice(0, 600) : undefined
  });
}

/* ------------------------------------------------------------------ */
/* Metadatos (película / serie)                                        */
/* ------------------------------------------------------------------ */

async function movieMeta(base, contentId) {
  const asset = await resolver.getItem(contentId, MOVIE_ITEM_TYPE);
  if (!asset || !asset.contentId) return null;
  const poster = imageUrl(base, asset.posterUrl, 300, 450);
  const background = imageUrl(base, asset.posterUrl, 1280, 720);
  return stripUndefined({
    id: PREFIX_MOVIE + asset.contentId,
    type: 'movie',
    name: String(asset.name || 'Sin título'),
    poster,
    background,
    description: asset.description || asset.alias || '',
    releaseInfo: asset.releaseTime ? String(asset.releaseTime).slice(0, 4) : undefined,
    runtime: asset.duration || undefined,
    genres: splitList(asset.tags).length ? splitList(asset.tags) : undefined,
    cast: splitList(asset.actorDisplay).length ? splitList(asset.actorDisplay) : undefined,
    director: splitList(asset.director).length ? splitList(asset.director) : undefined,
    imdbRating: asset.score ? String(asset.score) : undefined
  });
}

// Temporadas de una serie: la ficha propia más las de sameSeasonSeriesList,
// cada una con sus episodios (simpleProgramList).
async function seriesSeasons(asset) {
  const ownId = String(asset.contentId || '');
  const related = Array.isArray(asset.sameSeasonSeriesList) ? asset.sameSeasonSeriesList : [];
  const entries = related
    .filter(entry => entry && entry.contentId)
    .map(entry => ({ contentId: String(entry.contentId), seasonNumber: Number(entry.seasonNumber) || 0 }));
  if (!entries.some(entry => entry.contentId === ownId)) {
    entries.unshift({ contentId: ownId, seasonNumber: 0 });
  }
  const seasons = await Promise.all(entries.slice(0, 40).map(async entry => {
    if (entry.contentId === ownId) {
      return { seasonNumber: entry.seasonNumber > 0 ? entry.seasonNumber : 1, contentId: ownId, episodes: Array.isArray(asset.simpleProgramList) ? asset.simpleProgramList : [] };
    }
    const relatedAsset = await resolver.getItem(entry.contentId, SERIES_ITEM_TYPE).catch(() => null);
    return {
      seasonNumber: entry.seasonNumber > 0 ? entry.seasonNumber : 1,
      contentId: entry.contentId,
      episodes: relatedAsset && Array.isArray(relatedAsset.simpleProgramList) ? relatedAsset.simpleProgramList : []
    };
  }));
  seasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
  return seasons;
}

function sortedEpisodes(episodes) {
  return episodes.slice().sort((a, b) => (Number(a.seriesNumber) || 0) - (Number(b.seriesNumber) || 0));
}

function episodeNumber(episode, index) {
  const number = Number(episode && episode.seriesNumber);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : index + 1;
}

async function seriesMeta(base, contentId) {
  const asset = await resolver.getItem(contentId, SERIES_ITEM_TYPE);
  if (!asset || !asset.contentId) return null;
  const id = PREFIX_SERIES + asset.contentId;
  const seasons = await seriesSeasons(asset);
  const videos = [];
  for (const season of seasons) {
    sortedEpisodes(season.episodes).forEach((episode, index) => {
      if (!episode || !episode.contentId) return;
      const number = episodeNumber(episode, index);
      videos.push(stripUndefined({
        id: id + ':' + season.seasonNumber + ':' + number,
        season: season.seasonNumber,
        episode: number,
        title: episode.name || ('Episodio ' + number),
        thumbnail: episode.posterUrl ? imageUrl(base, episode.posterUrl, 640, 360) : undefined
      }));
    });
  }
  const poster = imageUrl(base, asset.posterUrl, 300, 450);
  const background = imageUrl(base, asset.posterUrl, 1280, 720);
  return stripUndefined({
    id,
    type: 'series',
    name: String(asset.name || 'Sin título'),
    poster,
    background,
    description: asset.description || asset.alias || '',
    releaseInfo: asset.releaseTime ? String(asset.releaseTime).slice(0, 4) : undefined,
    genres: splitList(asset.tags).length ? splitList(asset.tags) : undefined,
    cast: splitList(asset.actorDisplay).length ? splitList(asset.actorDisplay) : undefined,
    director: splitList(asset.director).length ? splitList(asset.director) : undefined,
    imdbRating: asset.score ? String(asset.score) : undefined,
    videos
  });
}

/* ------------------------------------------------------------------ */
/* Streams                                                             */
/* ------------------------------------------------------------------ */

function cachedStream(key) {
  const hit = streamCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { streamCache.delete(key); return null; }
  return hit.value;
}

function rememberStream(key, value, seconds) {
  const ttl = Math.max(45, Math.min(Number(seconds) || 300, 900) - 30);
  remember(streamCache, key, { value, expiresAt: Date.now() + ttl * 1000 });
}

const liveOpening = new Map();

function openLiveCached(code, force) {
  const key = 'live:' + code;
  if (!force) {
    const hit = cachedStream(key);
    if (hit) return Promise.resolve(hit);
  }
  let pending = liveOpening.get(key);
  if (!pending) {
    pending = resolver.openLive(code).then(opened => {
      const resolved = { url: opened.url, kind: opened.kind };
      rememberStream(key, resolved, opened.seconds);
      return resolved;
    }).finally(() => liveOpening.delete(key));
    liveOpening.set(key, pending);
  }
  return pending;
}

async function liveStream(channel) {
  return openLiveCached(channel.code, false);
}

async function vodStream(contentId, seriesContentId, durationSeconds) {
  const key = 'vod:' + contentId + '|' + (seriesContentId || '');
  let resolved = cachedStream(key);
  if (!resolved) {
    const opened = await resolver.openVod({ contentId, seriesContentId, durationSeconds });
    resolved = { url: opened.url, kind: opened.kind };
    rememberStream(key, resolved, opened.seconds);
  }
  return resolved;
}

// `chupervod_s_<contentId>:<temporada>:<episodio>` → episodio real del portal.
async function resolveSeriesEpisode(contentId, seasonNumber, episodeNo) {
  const asset = await resolver.getItem(contentId, SERIES_ITEM_TYPE);
  if (!asset) return null;
  const seasons = await seriesSeasons(asset);
  if (!seasons.length) return null;
  const season = seasons.find(item => item.seasonNumber === seasonNumber) || seasons[0];
  const episodes = sortedEpisodes(season.episodes.filter(episode => episode && episode.contentId));
  if (!episodes.length) return null;
  const episode = episodes.find(item => episodeNumber(item, episodes.indexOf(item)) === episodeNo) || episodes[episodeNo - 1];
  if (!episode) return null;
  return { episodeContentId: String(episode.contentId), seasonContentId: season.contentId, episodeName: episode.name || asset.name, asset };
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

let manifestCache = { base: '', manifest: null, expiresAt: 0 };
let manifestRefreshing = null;

// El manifest no espera al portal: si el guardado vencio se entrega al
// instante y se renueva por detras. El portal de Xuper a veces tarda 30-45 s y
// los reproductores cortaban la peticion (el watchdog reiniciaba el addon).
function buildManifestFresh(base) {
  if (!manifestRefreshing) {
    manifestRefreshing = composeManifest(base).finally(() => { manifestRefreshing = null; });
  }
  return manifestRefreshing;
}

async function buildManifest(base) {
  const hit = manifestCache.manifest && manifestCache.base === base ? manifestCache : null;
  if (hit && hit.expiresAt > Date.now()) return hit.manifest;
  if (hit) {
    buildManifestFresh(base).catch(() => {});
    return hit.manifest;
  }
  return buildManifestFresh(base);
}

async function composeManifest(base) {
  const vodCatalogs = await Promise.all(VOD_ALL.map(async def => {
    const extra = [];
    // Las categorías tienen fila fija (Estrenos, Terror...); sólo el catálogo
    // principal lleva el selector de género con todas las filas del portal.
    if (!def.row) {
      const genres = await genresForTab(def.tab);
      if (genres.length) extra.push({ name: 'genre', options: genres, isRequired: false });
    }
    extra.push({ name: 'search', isRequired: false });
    extra.push({ name: 'skip', isRequired: false });
    return { type: def.type, id: def.id, name: def.name, extra };
  }));
  const liveCategories = LIVE_CATEGORIES.filter(category => (channelsByCategory.get(category.key) || []).length > 0);
  const liveGenreOptions = liveCategories.map(category => category.label);
  const manifest = stripUndefined({
    id: ADDON_ID,
    version: ADDON_VERSION,
    name: 'CHUPERPICANTETV',
    description: 'TV en vivo, películas y series (Xuper).',
    logo: base + '/logo.svg',
    // Recursos como texto simple (forma que TavoTV/Roku reconocen, igual que
    // los addons superxlatino/combo); los prefijos van a nivel de manifiesto.
    resources: ['catalog', 'meta', 'stream'],
    types: ['tv', 'movie', 'series'],
    idPrefixes: [PREFIX_LIVE, 'chupervod_'],
    behaviorHints: { configurable: false },
    catalogs: [
      { type: 'tv', id: LIVE_CATALOG_ID, name: 'CHUPERPICANTETV · TV en vivo', extra: [
        { name: 'genre', options: liveGenreOptions, isRequired: false },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false }
      ] },
      ...liveCategories.map(category => ({
        type: 'tv',
        id: LIVE_CATEGORY_PREFIX + category.key,
        name: 'CHUPERPICANTETV · ' + category.label,
        extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }]
      })),
      ...vodCatalogs
    ]
  });
  manifestCache = { base, manifest, expiresAt: Date.now() + 10 * 60 * 1000 };
  return manifest;
}

/* ------------------------------------------------------------------ */
/* Handler HTTP                                                        */
/* ------------------------------------------------------------------ */

const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#101010"/><path d="M110 150h292v58H110zm0 77h292v58H110zm0 77h190v58H110z" fill="#d5ae55"/><text x="256" y="425" text-anchor="middle" font-family="Arial,sans-serif" font-size="42" font-weight="bold" fill="#fff">CHUPER</text></svg>';

function sendJson(req, res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function parseExtra(rawExtra, searchParams) {
  const out = {};
  if (rawExtra) {
    for (const part of rawExtra.split('&')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      out[safeDecode(part.slice(0, eq))] = safeDecode(part.slice(eq + 1));
    }
  }
  for (const name of ['skip', 'genre', 'search']) {
    if (out[name] === undefined && searchParams.has(name)) out[name] = searchParams.get(name);
  }
  const skip = Number(out.skip);
  return { skip: Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0, genre: out.genre || '', search: out.search || '' };
}

async function handleCatalog(req, res, base, type, catalogId, rawExtra, searchParams) {
  const extra = parseExtra(rawExtra, searchParams);
  const liveCategory = type === 'tv' ? categoryForCatalogId(catalogId) : null;
  if (type === 'tv' && (catalogId === LIVE_CATALOG_ID || liveCategory)) {
    const genreKey = liveCategory ? liveCategory.key : categoryKeyForGenre(extra.genre);
    let rows = genreKey ? (channelsByCategory.get(genreKey) || []) : channels;
    if (extra.search) {
      const wanted = extra.search.toLowerCase();
      rows = rows.filter(channel => channel.name.toLowerCase().includes(wanted));
    }
    const metas = rows.slice(extra.skip, extra.skip + TV_CATALOG_PAGE).map(channel => stripUndefined({
      id: makeChannelId(channel.code),
      type: 'tv',
      name: channel.name,
      poster: imageUrl(base, channel.logo, 240, 240),
      description: channelDescription(channel),
      genres: [LIVE_CATEGORIES.find(item => item.key === categoryKeyForChannel(channel.name)).label]
    }));
    return sendJson(req, res, 200, { metas });
  }
  const def = catalogsById.get(type + ':' + catalogId);
  if (!def) return sendJson(req, res, 404, { metas: [], error: 'catalog_not_found' });
  let assets = [];
  if (extra.search) {
    assets = await searchItems(extra.search, def.contentType, extra.skip, CATALOG_PAGE);
  } else {
    const columnId = await columnForCatalog(def, def.row || extra.genre);
    if (columnId) assets = await catalogItems(columnId, def.contentType, extra.skip, CATALOG_PAGE);
  }
  const metas = assets.map(asset => catalogMeta(def, asset, base)).filter(Boolean);
  return sendJson(req, res, 200, { metas });
}

async function handleMeta(req, res, base, type, id) {
  let meta = null;
  if (type === 'tv') {
    const channel = channelsById.get(id);
    if (channel) {
      meta = stripUndefined({
        id: makeChannelId(channel.code),
        type: 'tv',
        name: channel.name,
        poster: imageUrl(base, channel.logo, 300, 300),
        description: channelDescription(channel),
        genres: [LIVE_CATEGORIES.find(item => item.key === categoryKeyForChannel(channel.name)).label]
      });
    }
  } else if (type === 'movie' && id.startsWith(PREFIX_MOVIE)) {
    meta = await movieMeta(base, id.slice(PREFIX_MOVIE.length));
  } else if (type === 'series' && id.startsWith(PREFIX_SERIES)) {
    const contentId = id.slice(PREFIX_SERIES.length).split(':')[0];
    meta = await seriesMeta(base, contentId);
    if (meta) meta.id = id;
  }
  if (!meta) return sendJson(req, res, 404, { meta: null });
  return sendJson(req, res, 200, { meta });
}

async function handleStream(req, res, base, type, id) {
  const streams = [];
  try {
    if (type === 'tv') {
      const channel = channelsById.get(id);
      if (channel) {
        const resolved = await liveStream(channel);
        streams.push(stripUndefined({
          name: 'CHUPERPICANTETV',
          title: channel.name + ' · En vivo',
          description: 'Xuper · TV en vivo (' + (resolved.kind === 'hls' ? 'HLS' : 'Directo') + ')',
          url: base + liveChannelPath(channel.code),
          behaviorHints: { notWebReady: false }
        }));
      }
    } else if (type === 'movie' && id.startsWith(PREFIX_MOVIE)) {
      const contentId = id.slice(PREFIX_MOVIE.length);
      const asset = await resolver.getItem(contentId, MOVIE_ITEM_TYPE).catch(() => null);
      const durationSeconds = parseDurationSeconds(asset && asset.duration);
      const resolved = await vodStream(contentId, '', durationSeconds);
      streams.push(stripUndefined({
        name: 'CHUPERPICANTETV',
        title: String((asset && asset.name) || 'Película') + ' · ' + (resolved.kind === 'hls' ? 'HLS' : 'Directo'),
        description: 'Xuper · Película',
        url: base + resolved.url,
        behaviorHints: { notWebReady: false }
      }));
    } else if (type === 'series' && id.startsWith(PREFIX_SERIES)) {
      const rest = id.slice(PREFIX_SERIES.length);
      const parts = rest.split(':');
      const contentId = parts[0];
      const seasonNumber = Number(parts[1]) || 1;
      const episodeNo = Number(parts[2]) || 1;
      const episode = await resolveSeriesEpisode(contentId, seasonNumber, episodeNo);
      if (episode) {
        const durationSeconds = parseDurationSeconds(episode.asset && episode.asset.duration);
        const resolved = await vodStream(episode.episodeContentId, episode.seasonContentId, durationSeconds);
        streams.push(stripUndefined({
          name: 'CHUPERPICANTETV',
          title: (episode.episodeName || episode.asset.name || 'Serie') + ' · ' + (resolved.kind === 'hls' ? 'HLS' : 'Directo'),
          description: 'Xuper · Serie T' + seasonNumber + 'E' + episodeNo,
          url: base + resolved.url,
          behaviorHints: { notWebReady: false }
        }));
      }
    }
  } catch (error) {
    console.error('[xuper-addon] stream ' + type + ' falló: ' + (error && error.message ? error.message : 'error'));
  }
  return sendJson(req, res, 200, { streams });
}

function liveChannelPath(code) {
  return '/xuper/live/ch/' + encodeURIComponent(code) + '/playlist.m3u8';
}

// Playlist de una URL estable de canal: si la sesion del firmador murio
// (reinicio del addon o del proxy, o sesion vencida) se abre otra y el
// reproductor sigue con la misma URL sin quedarse en 404.
async function serveStableLivePlaylist(req, res, code) {
  let force = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let resolved;
    try {
      resolved = await openLiveCached(code, force);
    } catch (error) {
      console.error('[xuper-addon] live ' + code + ' no abrio: ' + (error && error.message ? error.message : 'error'));
      break;
    }
    let response = null;
    let text = '';
    try {
      response = await fetch(PROXY_URL + resolved.url, { signal: AbortSignal.timeout(15000) });
      text = await response.text();
    } catch (error) {
      response = null;
    }
    if (response && response.status === 200 && text.indexOf('#EXTM3U') >= 0) {
      res.writeHead(200, {
        'content-type': response.headers.get('content-type') || 'application/vnd.apple.mpegurl; charset=utf-8',
        'content-length': String(Buffer.byteLength(text, 'utf8')),
        'cache-control': 'no-store'
      });
      return res.end(req.method === 'HEAD' ? undefined : text);
    }
    // Un 404 es la sesion del firmador (se abre otra); un 502 o un corte de
    // tiempo se reintenta sobre la MISMA sesion: reabrir pierde la cache de
    // segmentos y el adelanto, y ademas pide otro playCode al portal.
    if (response && response.status === 404) force = true;
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 120));
  }
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end('canal en vivo no disponible');
}

function proxyToXuper(req, res) {
  const target = new URL(req.url, PROXY_URL);
  const headers = {};
  for (const name of ['content-type', 'range', 'accept', 'if-none-match', 'content-length']) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  const upstream = http.request(target, { method: req.method, headers }, upstreamRes => {
    const out = {};
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag', 'last-modified', 'location']) {
      if (upstreamRes.headers[name] !== undefined) out[name] = upstreamRes.headers[name];
    }
    res.writeHead(upstreamRes.statusCode || 502, out);
    if (req.method === 'HEAD') { upstreamRes.resume(); res.end(); return; }
    upstreamRes.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('proxy Xuper no disponible');
  });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}

async function handleRequest(req, res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('access-control-allow-headers', 'Content-Type, Range');
  res.setHeader('access-control-expose-headers', 'Content-Range, Content-Length, Accept-Ranges');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, 'http://localhost');
  const rawPath = url.pathname;
  const stableLiveMatch = /^\/xuper\/live\/ch\/([^/]+)\/playlist\.m3u8$/.exec(rawPath);
  if (stableLiveMatch) return serveStableLivePlaylist(req, res, safeDecode(stableLiveMatch[1]));
  if (rawPath.startsWith('/xuper/')) return proxyToXuper(req, res);

  const base = baseFromRequest(req);
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(req, res, 405, { error: 'method_not_allowed' });

  if (rawPath === '/health') {
    return sendJson(req, res, 200, { status: 'ok', addon: 'CHUPERPICANTETV', version: ADDON_VERSION, channelCount: channels.length, proxy: PROXY_URL });
  }
  if (rawPath === '/debug/xuper') {
    return sendJson(req, res, 200, await resolver.diagnose());
  }
  if (rawPath === '/logo.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
    return res.end(req.method === 'HEAD' ? undefined : LOGO_SVG);
  }
  if (rawPath === '/' || rawPath === '/index.html') {
    const html = '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CHUPERPICANTETV</title>'
      + '<style>body{margin:0;background:#0b0b0b;color:#f4f4f4;font:16px system-ui;display:grid;min-height:100vh;place-items:center}main{max-width:640px;padding:32px;border:1px solid #80652d;border-radius:18px;background:#151515}h1{color:#d7b35b;letter-spacing:.08em}code{color:#e5c878;overflow-wrap:anywhere}</style></head>'
      + '<body><main><h1>CHUPERPICANTETV</h1><p>Addon Stremio: TV en vivo, películas y series (Xuper).</p>'
      + '<p>Instálalo en Stremio con la URL del manifiesto:</p><p><code>' + base + '/manifest.json</code></p></main></body></html>';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(req.method === 'HEAD' ? undefined : html);
  }
  if (rawPath === '/manifest.json') return sendJson(req, res, 200, await buildManifest(base));

  const catalogMatch = /^\/catalog\/(tv|movie|series)\/([^/]+?)(?:\/(.+?))?\.json$/.exec(rawPath);
  if (catalogMatch) {
    return handleCatalog(req, res, base, catalogMatch[1], safeDecode(catalogMatch[2]), catalogMatch[3], url.searchParams);
  }
  const metaMatch = /^\/meta\/(tv|movie|series)\/(.+)\.json$/.exec(rawPath);
  if (metaMatch) return handleMeta(req, res, base, metaMatch[1], safeDecode(metaMatch[2]));
  const streamMatch = /^\/stream\/(tv|movie|series)\/(.+)\.json$/.exec(rawPath);
  if (streamMatch) return handleStream(req, res, base, streamMatch[1], safeDecode(streamMatch[2]));

  return sendJson(req, res, 404, { error: 'not_found' });
}

/* ------------------------------------------------------------------ */
/* Proxy Xuper como proceso hijo                                       */
/* ------------------------------------------------------------------ */

let proxyChild = null;
let shuttingDown = false;

function startProxy() {
  if (process.env.XUPER_ADDON_NO_PROXY === '1') return;
  const entry = path.join(root, 'xuper-proxy', 'server.js');
  if (!fs.existsSync(entry)) {
    console.error('[xuper-addon] falta xuper-proxy/server.js; se usa XUPER_UPSTREAM_URL=' + PROXY_URL);
    return;
  }
  const env = { ...process.env, XUPER_PROXY_PORT: String(PROXY_PORT), XUPER_PROXY_BIND: '127.0.0.1' };
  proxyChild = spawn(process.execPath, [entry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proxyChild.stdout.on('data', chunk => process.stdout.write(chunk));
  proxyChild.stderr.on('data', chunk => process.stderr.write(chunk));
  proxyChild.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error('[xuper-addon] proxy Xuper terminó (' + (signal || code) + '); reiniciando en 2 s');
    setTimeout(() => { if (!shuttingDown) startProxy(); }, 2000);
  });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    console.error('[xuper-addon] error en ' + String(req.url || '').split('?')[0] + ': ' + (error && error.message ? error.message : 'desconocido'));
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ streams: [], metas: [], error: 'internal_error' }));
    } else {
      res.end();
    }
  });
});

startProxy();
scheduleChannelRefresh(Math.min(5000, CHANNELS_REFRESH_MS));
server.listen(PORT, HOST, () => {
  console.log('[CHUPERPICANTETV] addon + proxy Xuper escuchando en http://' + HOST + ':' + PORT +
    ' (proxy interno ' + PROXY_URL + ')');
  console.log('[CHUPERPICANTETV] ' + channels.length + ' canales en vivo; ' + VOD_ALL.length + ' catálogos VOD');
});

function shutdown() {
  shuttingDown = true;
  try { if (proxyChild) proxyChild.kill('SIGTERM'); } catch { /* ya terminó */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
