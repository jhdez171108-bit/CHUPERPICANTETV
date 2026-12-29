/**
 * Resolución Xuper para el addon Stremio: sesión local del proxy, señal en
 * vivo, pistas VOD, CDN y apertura del firmador. Todas las llamadas van al
 * proxy local (xuper-proxy/server.js), que mantiene en memoria las licencias
 * y los tokens; aquí solo se copian los campos públicos que el proxy ya
 * expone en su API PortalCore local.
 */
const REQUEST_TIMEOUT_MS = 20000;
const LIVE_COLUMN_ID = 76182;
const SLB_VOD_LIVE_CODES = ['masnew_live'];
const MAX_COPIES = 8;

export function bareHost(mainAddr) {
  let text = String(mainAddr || '');
  if (text.indexOf('https://') === 0) text = text.slice(8);
  if (text.indexOf('http://') === 0) text = text.slice(7);
  const end = text.indexOf('/');
  if (end >= 0) text = text.slice(0, end);
  const query = text.indexOf('?');
  if (query >= 0) text = text.slice(0, query);
  return text.trim();
}

export function isCflUrl(url) {
  const text = String(url || '');
  const query = text.slice(text.lastIndexOf('?') + 1).split('&');
  return query.some(part => part.trim() === 'sign_type=cfl');
}

export function withScheme(mainAddr) {
  const clean = String(mainAddr || '').replace(/\/+$/, '');
  if (!clean) return '';
  return clean.indexOf('http://') === 0 || clean.indexOf('https://') === 0 ? clean : 'https://' + clean;
}

/** CDN «live» con token cfl: {host, scheme, authBase} por cada URL permitida. */
export function liveCdnsFromSlb(slbData) {
  const list = slbData && Array.isArray(slbData.cdn_list) ? slbData.cdn_list : [];
  const out = [];
  for (const cdn of list) {
    if (!cdn || String(cdn.tag || '') !== 'live') continue;
    const host = bareHost(cdn.main_addr);
    if (!host) continue;
    const scheme = /^https:\/\//i.test(String(cdn.main_addr || '')) ? 'https' : 'http';
    const urls = Array.isArray(cdn.url_list) ? cdn.url_list : [];
    for (const entry of urls) {
      if (!entry || !entry.url) continue;
      if (!isCflUrl(entry.url) && String(entry.sign_type || '') !== 'cfl') continue;
      out.push({ host, scheme, authBase: String(entry.url) });
    }
  }
  return out;
}

export function liveSlbTtlSeconds(slbData) {
  const text = slbData && typeof slbData === 'object' ? String(slbData.invalidTime || '') : '';
  let ttl = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(ttl > 0)) ttl = 300;
  return Math.min(14400, Math.max(300, ttl));
}

/**
 * Señal {playCode, license} de una sola entrada (misma regla que el cliente
 * web): gana la primera completa; si ninguna lo está, la primera licencia
 * acompaña al primer playCode disponible.
 */
export function pickLiveSignal(list) {
  const entries = Array.isArray(list) ? list : [];
  let firstLicense = null;
  for (const entry of entries) {
    if (entry && entry.license && firstLicense === null) firstLicense = String(entry.license);
  }
  for (const entry of entries) {
    if (entry && entry.playCode && entry.license) {
      return { playCode: String(entry.playCode), license: String(entry.license) };
    }
  }
  for (const entry of entries) {
    if (!entry || !entry.playCode) continue;
    return { playCode: String(entry.playCode), license: firstLicense || '' };
  }
  return null;
}

/** Pistas VOD del título, mejor primero (h264 y mp4 delante). */
export function rankedVodTracks(playData) {
  const data = playData && typeof playData === 'object' ? playData : {};
  const episodeList = Array.isArray(data.episodeList) ? data.episodeList : [];
  const episode = episodeList[0];
  if (!episode || typeof episode !== 'object') return [];
  const totalMovieList = Array.isArray(episode.totalMovieList) ? episode.totalMovieList : [];
  const out = [];
  for (const quality of totalMovieList) {
    if (!quality || !Array.isArray(quality.movieList)) continue;
    for (const track of quality.movieList) {
      if (!track || !String(track.contentId || '')) continue;
      const suppliers = Array.isArray(track.licenseList) ? track.licenseList : [];
      const license = suppliers[0] && suppliers[0].license ? String(suppliers[0].license) : '';
      const format = String(track.videoFormat || '').toLowerCase();
      const codec = String(track.encodeFormat || '').toLowerCase();
      out.push({
        contentId: String(track.contentId),
        license,
        ext: format === 'ts' ? 'ts' : 'mp4',
        codec,
        quality: String(track.quality || '').trim(),
        score: (codec === 'h264' ? 0 : 2) + (format === 'mp4' ? 0 : 1),
        order: out.length
      });
    }
  }
  out.sort((a, b) => a.score - b.score || a.order - b.order);
  return out;
}

/** CDN «vod» con auth libre cfl: {bases, auth}. */
export function vodCdnsFromSlb(slbData) {
  const list = slbData && Array.isArray(slbData.cdn_list) ? slbData.cdn_list : [];
  const cfl = [];
  const others = [];
  for (const cdn of list) {
    if (!cdn || String(cdn.tag || '') !== 'vod') continue;
    const urls = Array.isArray(cdn.url_list) ? cdn.url_list : [];
    for (const entry of urls) {
      if (!entry || !entry.url) continue;
      if (String(entry.tag || '') !== 'free') continue;
      const bases = [withScheme(cdn.main_addr)];
      const spare = String(cdn.spared_addr || '').trim();
      if (spare && bases.indexOf(withScheme(spare)) < 0) bases.push(withScheme(spare));
      const isCfl = isCflUrl(entry.url) || String(entry.sign_type || '') === 'cfl';
      (isCfl ? cfl : others).push({ bases: bases.filter(Boolean), auth: String(entry.url), cfl: isCfl });
      break;
    }
  }
  // Primero los CDN cfl (los ya probados); después los demás espejos del SLB,
  // que vod-stream sondea y usa solo si responden (algunos devuelven 403).
  return cfl.concat(others);
}

/** Vida del SLB VOD: lo menor entre invalidTime y `expired=` del auth. */
export function slbLifetimeSeconds(slbData) {
  const data = slbData && typeof slbData === 'object' ? slbData : {};
  const text = String(data.invalidTime || '');
  const declared = /^\d+$/.test(text) ? Number(text) : NaN;
  const cdns = vodCdnsFromSlb(data);
  const drift = declared > 0 ? declared : 300;
  if (!cdns.length) return 0;
  const match = /expired=(\d+)/.exec(cdns[0].auth);
  if (!match) return drift;
  const left = Number(match[1]) - Math.floor(Date.now() / 1000) - 300;
  if (!Number.isFinite(left) || left <= 0) return 0;
  return Math.min(drift, left);
}

/** Copias reproducibles {base}/vod/{contentId}_media.{ext}, mp4 antes que ts. */
export function buildVodCopies(tracks, cdns) {
  const copies = [];
  const seen = new Set();
  for (const track of tracks) {
    if (!track.license) continue;
    for (const cdn of cdns) {
      for (const base of cdn.bases) {
        const url = base + '/vod/' + track.contentId + '_media.' + track.ext;
        if (seen.has(url)) continue;
        seen.add(url);
        copies.push({ url, auth: cdn.auth, license: track.license, ext: track.ext });
        if (copies.length >= MAX_COPIES) return copies;
      }
    }
  }
  return copies;
}

/** Duración del catálogo ("HH:MM:SS", segundos o texto) a segundos. */
export function parseDurationSeconds(value) {
  if (!value) return 0;
  const text = String(value).trim();
  const hms = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3] || 0);
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n < 1000 ? n * 60 : n;
  }
  let total = 0;
  const hours = /(\d+)\s*(?:h|hr|hora|horas)/i.exec(text);
  const mins = /(\d+)\s*(?:m|min|mins|minuto|minutos)/i.exec(text);
  if (hours) total += Number(hours[1]) * 3600;
  if (mins) total += Number(mins[1]) * 60;
  return total;
}

function slbFields(liveCodeList) {
  return {
    hasPay: '0',
    userIdentity: '1',
    type: 'merge',
    lang: 'es',
    encMediaSupported: 1,
    liveCodeList,
    appParams: '',
    reserve1: '',
    pipFlag: '0'
  };
}

export function createXuperResolver(options) {
  const baseUrl = String((options && options.baseUrl) || 'http://127.0.0.1:8788').replace(/\/$/, '');
  const fetchImpl = (options && options.fetchImpl) || globalThis.fetch;
  const logger = (options && options.logger) || (() => {});

  // IP opcional para simular la ubicacion del cliente ante el portal (geo).
  const forwardXff = String((options && options.xff) || process.env.XUPER_XFF || '').trim();

  let session = null;
  let sessionInFlight = null;

  async function post(pathname, body) {
    const response = await fetchImpl(baseUrl + pathname, {
      method: 'POST',
      headers: forwardXff ? { 'content-type': 'application/json', 'x-forwarded-for': forwardXff, 'x-real-ip': forwardXff } : { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, text };
  }

  async function getSession(force) {
    if (session && !force) return session;
    if (!sessionInFlight) {
      sessionInFlight = (async () => {
        const result = await post('/api/portalCore/v8/active', {});
        const data = result.json && result.json.data ? result.json.data : null;
        if (!data || !data.userToken) throw new Error('xuper_session_unavailable');
        const portals = Array.isArray(data.portalCodeList) ? data.portalCodeList : [];
        const portalCode = (portals[0] && portals[0].portalCode) || 'masnew';
        const portalCodes = portals.map(entry => entry && entry.portalCode).filter(Boolean).map(String);
        session = { userToken: String(data.userToken), userId: String(data.userId || ''), portalCode: String(portalCode), portalCodes };
        return session;
      })();
      sessionInFlight.then(() => { sessionInFlight = null; }, () => { sessionInFlight = null; });
    }
    return sessionInFlight;
  }

  // Llamada PortalCore con la sesión local; si la sesión quedó vieja (401)
  // se re-activa una vez y se repite.
  async function portalWithSession(pathname, fields) {
    let lastEnvelope = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await getSession(attempt > 0);
      const bean = {
        userToken: current.userToken,
        userId: current.userId,
        portalCode: current.portalCode,
        ...fields
      };
      const result = await post(pathname, bean);
      const envelope = result.json || {};
      lastEnvelope = envelope;
      if (result.status === 401 || String(envelope.returnCode) === '401') continue;
      return envelope;
    }
    return lastEnvelope || {};
  }

  async function openLive(channelCode) {
    const sessionNow = await getSession();
    const play = await portalWithSession('/api/portalCore/v4/startPlayLive', {
      type: '1',
      columnId: LIVE_COLUMN_ID,
      channelCode
    });
    const list = play && play.data && Array.isArray(play.data.liveAddressList) ? play.data.liveAddressList : [];
    const signal = pickLiveSignal(list);
    if (!signal || !signal.playCode) throw new Error('xuper_live_sin_senal');
    if (/^https?:\/\//i.test(signal.playCode)) {
      return { url: signal.playCode, kind: 'direct', seconds: 14400, channelCode };
    }
    const slbEnvelope = await portalWithSession('/api/portalCore/v14/getSlbInfo', slbFields([channelCode]));
    const slb = slbEnvelope && slbEnvelope.data ? slbEnvelope.data : {};
    const cdns = liveCdnsFromSlb(slb);
    if (!cdns.length) throw new Error('xuper_live_sin_cdn');
    const ttlSeconds = liveSlbTtlSeconds(slb);
    const opened = await post('/xuper/live/openstream', {
      channelCode,
      playCode: signal.playCode,
      license: signal.license,
      ttlSeconds,
      cdns
    });
    if (opened.status !== 200 || !opened.json || !opened.json.url) {
      throw new Error('xuper_live_openstream_' + opened.status);
    }
    logger('[xuper-addon] live abierto cdns=' + cdns.length + ' ttl=' + (opened.json.seconds || ttlSeconds) + 's');
    return { url: String(opened.json.url), kind: 'hls', seconds: Number(opened.json.seconds) || ttlSeconds, channelCode };
  }

  async function openVod(input) {
    const contentId = String((input && input.contentId) || '');
    const seriesContentId = String((input && input.seriesContentId) || '');
    const durationSeconds = Number(input && input.durationSeconds) || 0;
    if (!contentId) throw new Error('xuper_vod_sin_id');

    const play = await portalWithSession('/api/portalCore/v10/startPlayVOD', {
      columnId: 0,
      contentId,
      seriesContentId,
      type: '1',
      startTime: 0,
      authType: ''
    });
    const tracks = rankedVodTracks(play && play.data);
    if (!tracks.length) {
      throw new Error('xuper_vod_sin_pistas' + (play && play.returnCode ? '_' + play.returnCode : ''));
    }
    const slbEnvelope = await portalWithSession('/api/portalCore/v14/getSlbInfo', slbFields(SLB_VOD_LIVE_CODES));
    const slb = slbEnvelope && slbEnvelope.data ? slbEnvelope.data : {};
    const cdns = vodCdnsFromSlb(slb);
    if (!cdns.length) throw new Error('xuper_vod_sin_cdn');
    const ttlSeconds = slbLifetimeSeconds(slb);
    if (!(ttlSeconds > 0)) throw new Error('xuper_vod_cdn_caducado');
    const copies = buildVodCopies(tracks, cdns);
    if (!copies.length) throw new Error('xuper_vod_sin_copias');

    // Primero la copia directa (mp4 real). Si el borde solo trae TS/H.265, el
    // firmador lo envuelve en una playlist HLS por rangos.
    let opened = await post('/xuper/vod/openstream', { copies, ttlSeconds, acceptTs: false, hls: false, durationSeconds });
    if (opened.status !== 200) {
      opened = await post('/xuper/vod/openstream', { copies, ttlSeconds, acceptTs: false, hls: true, durationSeconds });
    }
    if (opened.status !== 200 || !opened.json || !opened.json.url) {
      throw new Error('xuper_vod_openstream_' + opened.status);
    }
    const kind = opened.json.kind === 'hls' ? 'hls' : 'direct';
    logger('[xuper-addon] vod abierto pistas=' + tracks.length + ' copias=' + copies.length + ' tipo=' + kind + ' ttl=' + (opened.json.seconds || ttlSeconds) + 's');
    return { url: String(opened.json.url), kind, seconds: Number(opened.json.seconds) || ttlSeconds };
  }

  async function getTab(suffix) {
    const current = await getSession();
    const result = await post('/api/portalCore/getNextColumns', {
      userToken: current.userToken,
      userId: current.userId,
      portalCode: current.portalCode,
      pageNum: 1,
      pageSize: 50,
      columnCode: current.portalCode + '_' + suffix,
      version: ''
    });
    const data = result.json && result.json.data ? result.json.data : {};
    return Array.isArray(data.recommendList) ? data.recommendList : [];
  }

  async function getShelve(columnId, pageNum, pageSize) {
    const envelope = await portalWithSession('/api/portalCore/v3/getShelveData', {
      columnId: Number(columnId) || 0,
      columnType: '2',
      pageSize: Math.min(100, Math.max(1, Number(pageSize) || 50)),
      pageNum: Math.max(1, Number(pageNum) || 1),
      numDisplay: 0,
      encryptVersion: 0
    });
    const data = envelope && envelope.data ? envelope.data : {};
    return {
      assetList: Array.isArray(data.assetList) ? data.assetList : [],
      totalSize: Number(data.totalSize) || 0,
      hasMore: !!data.hasMore
    };
  }

  async function getItem(contentId, type) {
    const envelope = await portalWithSession('/api/portalCore/v4/getItemData', {
      contentId: String(contentId || ''),
      type: String(type || '1'),
      sortType: '1',
      language: 'es',
      macAddr: ''
    });
    const data = envelope && envelope.data ? envelope.data : {};
    return data && data.assetData ? data.assetData : null;
  }

  async function search(query, pageNum, pageSize) {
    const envelope = await portalWithSession('/api/portalCore/v3/searchByName', {
      columnId: '',
      value: String(query || ''),
      type: '1',
      pageSize: Math.min(50, Math.max(1, Number(pageSize) || 30)),
      pageNum: Math.max(1, Number(pageNum) || 1),
      filter: ''
    });
    const data = envelope && envelope.data ? envelope.data : {};
    const groups = Array.isArray(data.searchItemList) ? data.searchItemList : [];
    const items = [];
    for (const group of groups) {
      const list = group && Array.isArray(group.itemList) ? group.itemList : [];
      for (const item of list) items.push(item);
    }
    return { items, totalSize: Number(data.totalSize) || items.length };
  }

  // Resumen para /debug/xuper: portal asignado a esta IP y filas de los catalogos VOD.
  async function diagnose() {
    const out = {};
    try {
      const current = await getSession(true);
      out.portalCode = current.portalCode;
      out.portalCodes = current.portalCodes || [];
      out.userId = current.userId;
    } catch (error) {
      out.sessionError = String((error && error.message) || error);
    }
    for (const suffix of ['movies', 'series']) {
      try {
        const rows = await getTab(suffix);
        out[suffix] = {
          rows: rows.length,
          names: rows.slice(0, 6).map(row => (row && (row.name || row.columnName || row.title || row.contentName)) || null),
          keys: rows[0] ? Object.keys(rows[0]) : []
        };
      } catch (error) {
        out[suffix + 'Error'] = String((error && error.message) || error);
      }
    }
    return out;
  }

  return { getSession, portalWithSession, openLive, openVod, getTab, getShelve, getItem, search, diagnose };
}
