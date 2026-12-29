/**
 * Catálogo VOD actualizado desde el portal (sin emulación Android).
 *
 * Reproduce las consultas de catálogo que el APK 49920 hace al portal:
 *   - v8/active                      → sesión de terminal (solo memoria)
 *   - getNextColumns                 → filas de cada pestaña (paginadas)
 *   - v3/getShelveData               → fichas completas de una fila (paginadas)
 *   - v4/getItemData                 → ficha detallada de una película/serie
 *
 * Todo se pide con la identidad real del terminal y el sobre 3DES del
 * cliente (`cdn-refresh.js`). Los datos que se publican son SOLO metadatos y
 * pósteres públicos: nunca pistas, licencias, URLs de reproducción ni campos
 * internos desconocidos. Las respuestas se guardan en memoria con TTL corto
 * y, si el portal falla, la capa local conserva la captura de disco.
 *
 * Los tokens de sesión viven SOLO en memoria y no se registran en logs.
 * Activable/desactivable desde `server.js` con `XUPER_PROXY_VOD_REFRESH`.
 */
'use strict';

var portal = require('./cdn-refresh');

var PORTAL_CODE = portal.IDENTITY.portalCode;
var ROW_PAGE_SIZE = 100;
var MAX_ROW_PAGES = 50;
var SHELVE_PAGE_SIZE = 100;
var MAX_SHELVE_PAGE_SIZE = 100;
var MAX_SEARCH_PAGE_SIZE = 50;
var MAX_ITEM_CACHE = 500;
var MAX_SHELVE_CACHE = 300;
var MAX_TEXT_LENGTH = 4000;
var MAX_EPISODES = 500;
var MAX_RELATED = 100;

var DEFAULT_TAB_TTL_MS = 10 * 60 * 1000;
var DEFAULT_SHELVE_TTL_MS = 5 * 60 * 1000;
var DEFAULT_ITEM_TTL_MS = 10 * 60 * 1000;
var DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
var DEFAULT_REFRESH_MS = 15 * 60 * 1000;

var DEFAULT_HOSTS = portal.DEFAULT_HOSTS;

var POSTER_URL_RE = /^https:\/\/[a-z0-9.-]+\/public\/images\/[a-z0-9_-][a-z0-9_.-]*$/i;
var CONTENT_ID_RE = /^[a-z0-9_-]{1,80}$/i;

var TEXT_FIELDS = [
    'alias', 'tags', 'description', 'actorDisplay', 'director', 'duration',
    'releaseTime', 'originalCountry', 'viewPoint'
];

function cleanText(value, maxLength) {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (!text) return '';
    if (maxLength && text.length > maxLength) text = text.slice(0, maxLength);
    return text;
}

function cleanToken(value, maxLength) {
    var text = cleanText(value, maxLength || 40);
    return /^[a-z0-9_-]+$/i.test(text) ? text : '';
}

function cleanNumber(value) {
    if (value === null || typeof value === 'undefined' || value === '') return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
}

function validPosterUrl(value) {
    var text = cleanText(value, 512);
    if (!text || !POSTER_URL_RE.test(text)) return '';
    return text;
}

function pickPoster(source) {
    var direct = validPosterUrl(source && source.posterUrl);
    if (direct) return direct;
    var list = source && Array.isArray(source.posterList) ? source.posterList : [];
    var preferred = ['poster', 'stage', 'icon'];
    for (var p = 0; p < preferred.length; p++) {
        for (var i = 0; i < list.length; i++) {
            var item = list[i];
            if (!item || typeof item !== 'object') continue;
            if (String(item.fileType || '').toLowerCase() !== preferred[p]) continue;
            var url = validPosterUrl(item.fileUrl);
            if (url) return url;
        }
    }
    return '';
}

// Episodio de una serie (`simpleProgramList`): solo los campos públicos que
// necesita la ficha (identificador, número, nombre, duración, calidad y
// póster válido). Las entradas sin contentId válido se descartan.
function normalizeEpisode(source) {
    if (!source || typeof source !== 'object') return null;
    var contentId = cleanText(source.contentId, 80);
    if (!CONTENT_ID_RE.test(contentId)) return null;
    var out = { contentId: contentId };
    var name = cleanText(source.name, 300);
    if (name) out.name = name;
    var seriesNumber = cleanNumber(source.seriesNumber);
    if (seriesNumber !== null && seriesNumber >= 0) out.seriesNumber = seriesNumber;
    var duration = cleanText(source.duration, 80);
    if (duration) out.duration = duration;
    var quality = cleanText(source.quality, 80);
    if (quality) out.quality = quality;
    var posterUrl = pickPoster(source);
    if (posterUrl) out.posterUrl = posterUrl;
    return out;
}

function normalizeEpisodeList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    var seen = Object.create(null);
    for (var i = 0; i < list.length && output.length < MAX_EPISODES; i++) {
        var episode = normalizeEpisode(list[i]);
        if (!episode || seen[episode.contentId]) continue;
        seen[episode.contentId] = true;
        output.push(episode);
    }
    return output;
}

// Temporada relacionada (`sameSeasonSeriesList`): solo referencia pública.
function normalizeRelated(source) {
    if (!source || typeof source !== 'object') return null;
    var contentId = cleanText(source.contentId, 80);
    if (!CONTENT_ID_RE.test(contentId)) return null;
    var out = { contentId: contentId };
    var name = cleanText(source.name, 300);
    if (name) out.name = name;
    var seasonNumber = cleanNumber(source.seasonNumber);
    if (seasonNumber !== null) out.seasonNumber = seasonNumber;
    var posterUrl = pickPoster(source);
    if (posterUrl) out.posterUrl = posterUrl;
    return out;
}

function normalizeRelatedList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    var seen = Object.create(null);
    for (var i = 0; i < list.length && output.length < MAX_RELATED; i++) {
        var related = normalizeRelated(list[i]);
        if (!related || seen[related.contentId]) continue;
        seen[related.contentId] = true;
        output.push(related);
    }
    return output;
}

// Proyección explícita de una ficha del portal. Cualquier campo que no esté
// en esta lista (mediaCode, license, authInfoList, etc.) no sale de aquí.
function normalizeAsset(source) {
    if (!source || typeof source !== 'object') return null;
    var contentId = cleanText(source.contentId, 80);
    if (!CONTENT_ID_RE.test(contentId)) return null;
    var name = cleanText(source.name, 300);
    if (!name) return null;

    var programType = cleanToken(source.programType, 40).toLowerCase();
    var legacyType = cleanToken(source.contentType, 20).toLowerCase();
    var semanticType = programType ||
        (legacyType === 'movie' || legacyType === 'teleplay' || legacyType === 'trailer' ? legacyType : '');
    if (!semanticType) return null;

    var asset = {
        contentId: contentId,
        name: name,
        contentType: semanticType
    };
    if (programType) asset.programType = programType;

    // El APK usa `type` como selector de ficha en getItemData ('1' película,
    // '0' serie...). Se conserva el valor real del portal si es válido.
    var itemType = cleanToken(source.type, 4);
    if (/^[0-9]{1,2}$/.test(itemType)) asset.type = itemType;
    else asset.type = semanticType === 'teleplay' ? '2' : '1';

    for (var i = 0; i < TEXT_FIELDS.length; i++) {
        var key = TEXT_FIELDS[i];
        var text = cleanText(source[key], key === 'description' ? MAX_TEXT_LENGTH : 800);
        if (text) asset[key] = text;
    }

    var score = cleanNumber(source.score);
    if (score !== null && score > 0 && score <= 10) asset.score = score;

    var updateCount = cleanNumber(source.updateCount);
    if (updateCount !== null && updateCount > 0) asset.updateCount = updateCount;

    var volume = cleanNumber(source.volumnCount);
    if (volume !== null && volume > 0) asset.volumnCount = volume;

    var moreSubtitle = cleanNumber(source.moreSubtitle);
    if (moreSubtitle !== null && moreSubtitle > 0) asset.moreSubtitle = moreSubtitle;

    var moreAudio = cleanNumber(source.moreAudio);
    if (moreAudio !== null && moreAudio > 0) asset.moreAudio = moreAudio;

    var posterUrl = pickPoster(source);
    if (posterUrl) asset.posterUrl = posterUrl;

    var episodes = normalizeEpisodeList(source.simpleProgramList);
    if (episodes.length) asset.simpleProgramList = episodes;

    var related = normalizeRelatedList(source.sameSeasonSeriesList);
    if (related.length) asset.sameSeasonSeriesList = related;

    return asset;
}

function normalizeAssetList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
        var asset = normalizeAsset(list[i]);
        if (!asset || seen[asset.contentId]) continue;
        seen[asset.contentId] = true;
        output.push(asset);
    }
    return output;
}

function normalizeRow(row, depth) {
    if (!row || typeof row !== 'object') return null;
    depth = depth || 0;
    var out = {};
    var id = cleanNumber(row.id);
    if (id !== null) out.id = id;
    var columnId = cleanNumber(row.columnId);
    if (columnId !== null) out.columnId = columnId;
    var name = cleanText(row.name, 300);
    if (name) out.name = name;
    var alias = cleanText(row.alias, 300);
    if (alias) out.alias = alias;
    var code = cleanText(row.code, 120);
    if (code) out.code = code;
    var type = cleanToken(row.type, 8);
    if (type) out.type = type;
    var free = cleanText(row.free, 10);
    if (free) out.free = free;
    var style = cleanText(row.style, 80);
    if (style) out.style = style;

    if (Array.isArray(row.assetList) && row.assetList.length) {
        var assets = normalizeAssetList(row.assetList);
        if (assets.length) out.assetList = assets;
    }
    if (depth < 2 && Array.isArray(row.aggregationList) && row.aggregationList.length) {
        var children = [];
        for (var i = 0; i < row.aggregationList.length; i++) {
            var child = normalizeRow(row.aggregationList[i], (depth || 0) + 1);
            if (child) children.push(child);
        }
        if (children.length) out.aggregationList = children;
    }
    if (!out.name && !out.columnId && !out.assetList && !out.aggregationList) return null;
    return out;
}

function sanitizeError(error) {
    if (!error) return 'error';
    if (typeof error === 'string') return error.slice(0, 120);
    var text = error.message || error.error || String(error);
    return String(text).replace(/[\r\n]+/g, ' ').slice(0, 120);
}

function defaultTransport(host, route, bean) {
    return portal.postJson(host, route, portal.encodeBody(JSON.stringify(bean)))
        .then(function (response) {
            if (!response.ok) {
                return {
                    ok: false,
                    status: response.status,
                    error: response.error || ('http_' + (response.status || 'fail'))
                };
            }
            var envelope = portal.parseEnvelope(response.body);
            return {
                ok: true,
                status: response.status,
                returnCode: envelope.returnCode,
                errorMessage: envelope.errorMessage,
                data: envelope.data
            };
        });
}

function baseBean(session) {
    return Object.assign({
        userToken: String((session && session.userToken) || ''),
        userId: String((session && session.userId) || portal.IDENTITY.userId),
        hasPay: String((session && session.hasPay) || '0'),
        userIdentity: String((session && session.userIdentity) || '1'),
        portalCode: PORTAL_CODE,
        appVer: portal.APP_VER,
        lang: 'es'
    }, portal.deviceDict(session && session.sn));
}

function isAuthFailure(returnCode, errorMessage) {
    if (returnCode === undefined || returnCode === null) return false;
    var code = String(returnCode);
    if (code === '0' || code === '304') return false;
    // Otra instancia de la app o del renovador abrió sesión con v8/active y
    // el portal invalida la anterior (aaa100083 y compañeros de ac/f1.java).
    // Los errores de negocio del portal son portalNNNNNN (p. ej. ficha que no
    // existe); el resto (sesión caducada/ inválida) sí reintenta con v8/active.
    // portal200001 (version retirada) se supera renovando la sesion por otro
    // host; no es un error de negocio.
    if (code === 'portal200001') return true;
    if (/^portal\d+$/i.test(code)) return false;
    if (code === 'aaa100027' || code === 'aaa100028' || code === 'aaa100029' ||
        code === 'aaa100030' || code === 'aaa100048' || code === 'aaa100083') return true;
    if (/token|login|session|auth/i.test(String(errorMessage || ''))) return true;
    return code === '1' || code === '2' || code === '3' || code === '401' || code === '403';
}

function createVodCatalog(options) {
    options = options || {};
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var transport = typeof options.transport === 'function' ? options.transport : defaultTransport;
    var getPortalHosts = typeof options.getPortalHosts === 'function' ? options.getPortalHosts : null;
    var fallbackHosts = Array.isArray(options.fallbackHosts) && options.fallbackHosts.length
        ? options.fallbackHosts.slice()
        : DEFAULT_HOSTS.slice();
    var now = typeof options.now === 'function' ? options.now : Date.now;

    var tabTtlMs = Number(options.tabTtlMs) > 0 ? Number(options.tabTtlMs) : DEFAULT_TAB_TTL_MS;
    var shelveTtlMs = Number(options.shelveTtlMs) > 0 ? Number(options.shelveTtlMs) : DEFAULT_SHELVE_TTL_MS;
    var itemTtlMs = Number(options.itemTtlMs) > 0 ? Number(options.itemTtlMs) : DEFAULT_ITEM_TTL_MS;
    var sessionTtlMs = Number(options.sessionTtlMs) > 0 ? Number(options.sessionTtlMs) : DEFAULT_SESSION_TTL_MS;
    var refreshMs = Number(options.refreshMs) > 0 ? Number(options.refreshMs) : DEFAULT_REFRESH_MS;

    var session = null;
    var sessionHost = '';
    var sessionAt = 0;
    var sessionInFlight = null;
    var tabCache = Object.create(null);
    var tabInFlight = Object.create(null);
    var shelveCache = Object.create(null);
    var shelveInFlight = Object.create(null);
    var itemCache = Object.create(null);
    var itemInFlight = Object.create(null);
    var meta = {
        lastOkAt: 0,
        lastAttemptAt: 0,
        lastError: '',
        refreshes: 0,
        tabs: Object.create(null)
    };
    var timer = null;
    var stopped = false;

    function hostnameOf(origin) {
        return portal.hostnameOf(origin);
    }

    function hostsForAttempt(preferred) {
        var hosts = [];
        if (preferred) {
            var pref = hostnameOf(preferred);
            if (pref) hosts.push(pref);
        }
        if (getPortalHosts) {
            try {
                var resolved = getPortalHosts() || {};
                var main = hostnameOf(resolved.main);
                var backup = hostnameOf(resolved.backup);
                if (main && hosts.indexOf(main) < 0) hosts.push(main);
                if (backup && hosts.indexOf(backup) < 0) hosts.push(backup);
            } catch (e) { /* se usan los hosts fijos */ }
        }
        for (var i = 0; i < fallbackHosts.length; i++) {
            var h = hostnameOf(fallbackHosts[i]);
            if (h && hosts.indexOf(h) < 0) hosts.push(h);
        }
        return hosts;
    }

    function activeBody() {
        return portal.activeProfile();
    }

    function establishSession(force, preferredHost) {
        if (!force && session && (now() - sessionAt) < sessionTtlMs) {
            return Promise.resolve({ ok: true, session: session, host: sessionHost });
        }
        if (sessionInFlight) return sessionInFlight;
        sessionInFlight = (function () {
            var hosts = hostsForAttempt(preferredHost || sessionHost);
            var index = 0;
            var lastError = 'sin_host';
            function attempt() {
                if (index >= hosts.length) {
                    return Promise.resolve({ ok: false, error: lastError });
                }
                var host = hosts[index++];
                meta.lastAttemptAt = now();
                return transport(host, '/api/portalCore/v3/snToken', portal.snTokenBody()).then(function (snRes) {
                    if (!snRes || !snRes.ok || String(snRes.returnCode) !== '0' ||
                        !snRes.data || !snRes.data.snToken) {
                        lastError = 'sntoken_' + sanitizeError(
                            (snRes && (snRes.error || snRes.returnCode || snRes.status)) || 'fail');
                        return attempt();
                    }
                    var sn = portal.deriveSn(snRes.data.snToken, snRes.data.sn);
                    return transport(host, '/api/portalCore/v8/active',
                        portal.activeProfile(sn, snRes.data.snToken)).then(function (result) {
                        if (!result || !result.ok) {
                            lastError = 'active_' + sanitizeError(result && (result.error || result.status));
                            return attempt();
                        }
                        if (String(result.returnCode) !== '0' || !result.data || !result.data.userToken) {
                            lastError = 'active_rc_' + String(result.returnCode) +
                                (result.errorMessage ? '_' + sanitizeError(result.errorMessage) : '');
                            return attempt();
                        }
                        result.data.sn = sn;
                        result.data.snToken = snRes.data.snToken;
                        return { ok: true, host: host, session: result.data };
                    }, function (error) {
                        lastError = 'active_' + sanitizeError(error);
                        return attempt();
                    });
                }, function (error) {
                    lastError = 'sntoken_' + sanitizeError(error);
                    return attempt();
                });
            }
            return attempt().then(function (result) {
                sessionInFlight = null;
                if (!result.ok) return result;
                var previous = session;
                session = result.session;
                sessionHost = result.host;
                sessionAt = now();
                // Log solo del cambio de sesión, sin token ni identificadores.
                if (!previous) logger('[vod-catalog] sesión software obtenida');
                return result;
            });
        })();
        return sessionInFlight;
    }

    function callPortal(route, fields, retried) {
        return establishSession(false).then(function (sessionInfo) {
            if (!sessionInfo.ok) {
                var err = new Error(sessionInfo.error || 'sesion_no_disponible');
                err.code = 'session_unavailable';
                throw err;
            }
            var bean = baseBean(sessionInfo.session);
            var keys = Object.keys(fields || {});
            for (var i = 0; i < keys.length; i++) bean[keys[i]] = fields[keys[i]];
            return transport(sessionInfo.host, route, bean).then(function (result) {
                if (result && result.ok && String(result.returnCode) === '0') return result.data;
                if (result && result.ok) {
                    if (!retried && isAuthFailure(result.returnCode, result.errorMessage)) {
                        session = null;
                        return establishSession(true, sessionInfo.host).then(function () {
                            return callPortal(route, fields, true);
                        });
                    }
                    var businessError = new Error('portal_rc_' + String(result.returnCode));
                    businessError.returnCode = result.returnCode;
                    throw businessError;
                }
                if (!retried) {
                    session = null;
                    return establishSession(true, sessionInfo.host).then(function () {
                        return callPortal(route, fields, true);
                    });
                }
                var networkError = new Error('portal_' + sanitizeError(result && (result.error || result.status)));
                networkError.code = 'transport';
                throw networkError;
            });
        });
    }

    function pruneCache(cache, maxEntries) {
        var keys = Object.keys(cache);
        if (keys.length <= maxEntries) return;
        keys.sort(function (a, b) {
            return (Number(cache[a] && cache[a].fetchedAt) || 0) - (Number(cache[b] && cache[b].fetchedAt) || 0);
        });
        var remove = keys.length - maxEntries;
        for (var i = 0; i < remove; i++) delete cache[keys[i]];
    }

    function fetchChildColumn(columnId) {
        if (!columnId) return Promise.resolve([]);
        return getShelvePage({
            columnId: columnId,
            columnType: '2',
            pageNum: 1,
            pageSize: SHELVE_PAGE_SIZE
        }).then(function (result) {
            return result.assetList || [];
        }, function () {
            return [];
        });
    }

    function enrichAggregations(rows) {
        var tasks = [];
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            if (!row || !Array.isArray(row.aggregationList) || !row.aggregationList.length) continue;
            for (var j = 0; j < row.aggregationList.length; j++) {
                (function (child) {
                    if (!child || !child.columnId) return;
                    if (Array.isArray(child.assetList) && child.assetList.length) return;
                    tasks.push(fetchChildColumn(child.columnId).then(function (assets) {
                        if (assets && assets.length) child.assetList = assets;
                    }));
                })(row.aggregationList[j]);
            }
        }
        if (!tasks.length) return Promise.resolve(rows);
        return Promise.all(tasks).then(function () { return rows; });
    }

    function fetchTab(suffix) {
        var columnCode = PORTAL_CODE + '_' + suffix;
        var started = now();
        var rawRows = [];
        var version = '';
        var pageNum = 1;

        function nextPage() {
            if (pageNum > MAX_ROW_PAGES) return Promise.resolve();
            return callPortal('/api/portalCore/getNextColumns', {
                pageNum: pageNum,
                pageSize: ROW_PAGE_SIZE,
                columnCode: columnCode,
                version: ''
            }).then(function (data) {
                var list = data && Array.isArray(data.recommendList) ? data.recommendList : [];
                if (data && typeof data.version === 'string') version = data.version;
                if (!list.length) return null;
                for (var i = 0; i < list.length; i++) rawRows.push(list[i]);
                var total = Number(data && data.totalSize);
                if (isFinite(total) && total > 0 && rawRows.length >= total) return null;
                // La página siguiente puede repetir filas si el portal ignora
                // pageNum; se detiene igualmente al llegar a totalSize.
                if (list.length < ROW_PAGE_SIZE && !(isFinite(total) && rawRows.length < total)) return null;
                pageNum += 1;
                return nextPage();
            });
        }

        return nextPage().then(function () {
            var rows = [];
            var seenColumns = Object.create(null);
            for (var i = 0; i < rawRows.length; i++) {
                var row = normalizeRow(rawRows[i], 0);
                if (!row) continue;
                // Evita filas duplicadas si el portal repite páginas.
                if (row.columnId) {
                    if (seenColumns[row.columnId]) continue;
                    seenColumns[row.columnId] = true;
                }
                rows.push(row);
            }
            return enrichAggregations(rows).then(function () {
                var fetchedAt = now();
                var entry = {
                    rows: rows,
                    version: version,
                    fetchedAt: fetchedAt,
                    source: 'portal'
                };
                tabCache[suffix] = entry;
                meta.tabs[suffix] = {
                    rows: rows.length,
                    updatedAt: fetchedAt,
                    source: 'portal'
                };
                meta.lastOkAt = fetchedAt;
                meta.lastError = '';
                meta.refreshes += 1;
                logger('[vod-catalog] pestaña ' + suffix + ' actualizada: ' +
                    rows.length + ' fila(s) en ' + (fetchedAt - started) + ' ms');
                return entry;
            });
        });
    }

    function getTab(suffix, opts) {
        opts = opts || {};
        var key = cleanToken(suffix, 40).toLowerCase();
        if (!key) return Promise.reject(new Error('pestana_invalida'));
        var cached = tabCache[key];
        var timestamp = now();
        if (!opts.force && cached && (timestamp - cached.fetchedAt) < tabTtlMs) {
            return Promise.resolve({
                rows: cached.rows,
                version: cached.version,
                source: 'cache',
                updatedAt: cached.fetchedAt
            });
        }
        if (tabInFlight[key]) return tabInFlight[key];
        tabInFlight[key] = fetchTab(key).then(function (entry) {
            tabInFlight[key] = null;
            return {
                rows: entry.rows,
                version: entry.version,
                source: 'portal',
                updatedAt: entry.fetchedAt
            };
        }, function (error) {
            tabInFlight[key] = null;
            meta.lastError = sanitizeError(error);
            logger('[vod-catalog] no se pudo actualizar la pestaña ' + key +
                ' (' + meta.lastError + ')');
            if (cached) {
                return {
                    rows: cached.rows,
                    version: cached.version,
                    source: 'cache-obsoleta',
                    updatedAt: cached.fetchedAt
                };
            }
            throw error;
        });
        return tabInFlight[key];
    }

    function getHome(opts) {
        return getTab('featured', opts).then(function (result) {
            return {
                rows: result.rows,
                version: result.version,
                source: result.source,
                updatedAt: result.updatedAt
            };
        });
    }

    function normalizeShelveQuery(params) {
        var columnId = Number(params && params.columnId);
        if (!isFinite(columnId) || columnId <= 0 || Math.floor(columnId) !== columnId) return null;
        var columnType = cleanToken(params && params.columnType, 20) || '2';
        var pageNum = Number(params && params.pageNum);
        if (!isFinite(pageNum) || pageNum < 1) pageNum = 1;
        pageNum = Math.floor(pageNum);
        var pageSize = Number(params && params.pageSize);
        if (!isFinite(pageSize) || pageSize < 1) pageSize = 20;
        pageSize = Math.min(MAX_SHELVE_PAGE_SIZE, Math.floor(pageSize));
        var numDisplay = Number(params && params.numDisplay);
        if (!isFinite(numDisplay) || numDisplay < 0) numDisplay = 0;
        var encryptVersion = Number(params && params.encryptVersion);
        if (!isFinite(encryptVersion) || encryptVersion < 0) encryptVersion = 0;
        return {
            columnId: columnId,
            columnType: columnType,
            pageNum: pageNum,
            pageSize: pageSize,
            numDisplay: Math.floor(numDisplay),
            encryptVersion: Math.floor(encryptVersion)
        };
    }

    function getShelvePage(params, opts) {
        opts = opts || {};
        var query = normalizeShelveQuery(params);
        if (!query) return Promise.reject(new Error('columna_invalida'));
        var cacheKey = [query.columnId, query.columnType, query.pageNum, query.pageSize,
            query.numDisplay, query.encryptVersion].join('|');
        var cached = shelveCache[cacheKey];
        var timestamp = now();
        if (!opts.force && cached && (timestamp - cached.fetchedAt) < shelveTtlMs) {
            return Promise.resolve(Object.assign({}, cached.result, { source: 'cache' }));
        }
        if (shelveInFlight[cacheKey]) return shelveInFlight[cacheKey];
        shelveInFlight[cacheKey] = callPortal('/api/portalCore/v3/getShelveData', {
            columnId: query.columnId,
            columnType: query.columnType,
            pageSize: query.pageSize,
            pageNum: query.pageNum,
            numDisplay: query.numDisplay,
            encryptVersion: query.encryptVersion
        }).then(function (data) {
            data = data || {};
            var assets = normalizeAssetList(data.assetList);
            var total = cleanNumber(data.assetListTotalSize);
            if (total === null || total < 0) total = assets.length;
            total = Math.floor(total);
            var result = {
                columnId: query.columnId,
                columnType: query.columnType,
                pageNum: query.pageNum,
                pageSize: query.pageSize,
                version: cleanText(data.version, 120),
                totalSize: total,
                assetListTotalSize: total,
                assetList: assets,
                hasMore: query.pageNum * query.pageSize < total
            };
            var fetchedAt = now();
            shelveCache[cacheKey] = { fetchedAt: fetchedAt, result: result };
            pruneCache(shelveCache, MAX_SHELVE_CACHE);
            shelveInFlight[cacheKey] = null;
            return Object.assign({}, result, { source: 'portal' });
        }, function (error) {
            shelveInFlight[cacheKey] = null;
            if (cached) {
                return Object.assign({}, cached.result, { source: 'cache-obsoleta' });
            }
            throw error;
        });
        return shelveInFlight[cacheKey];
    }

    function getItem(contentId, type, opts) {
        opts = opts || {};
        var id = cleanText(contentId, 80);
        if (!CONTENT_ID_RE.test(id)) return Promise.reject(new Error('contentId_invalido'));
        var itemType = cleanToken(type, 8);
        if (!/^[0-9]{1,2}$/.test(itemType)) itemType = '1';
        var cacheKey = id + '|' + itemType;
        var cached = itemCache[cacheKey];
        var timestamp = now();
        if (!opts.force && cached && (timestamp - cached.fetchedAt) < itemTtlMs) {
            return Promise.resolve({ asset: cached.asset, source: 'cache' });
        }
        if (itemInFlight[cacheKey]) return itemInFlight[cacheKey];
        itemInFlight[cacheKey] = callPortal('/api/portalCore/v4/getItemData', {
            contentId: id,
            type: itemType,
            sortType: '1',
            language: 'es',
            macAddr: ''
        }).then(function (data) {
            var raw = data && data.assetData ? data.assetData : null;
            var asset = normalizeAsset(raw);
            var entry = { fetchedAt: now(), asset: asset };
            itemCache[cacheKey] = entry;
            pruneCache(itemCache, MAX_ITEM_CACHE);
            itemInFlight[cacheKey] = null;
            return { asset: asset, source: 'portal' };
        }, function (error) {
            itemInFlight[cacheKey] = null;
            if (cached) {
                return { asset: cached.asset, source: 'cache-obsoleta' };
            }
            throw error;
        });
        return itemInFlight[cacheKey];
    }

    // v3/searchByName: la búsqueda del catálogo se resuelve con la MISMA
    // sesión de terminal que el resto del catálogo. El front web solo tiene
    // un token local del proxy; reenviarlo al portal daba aaa100028. El bean
    // replica el del cliente (value/type/pageSize/pageNum/filter) y la
    // respuesta se proyecta con normalizeAssetList para no publicar campos
    // internos ni pósteres no permitidos.
    function search(value, opts) {
        opts = opts || {};
        var query = typeof value === 'string'
            ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
            : '';
        if (query.length > 80) query = query.slice(0, 80);
        if (!query) {
            return Promise.resolve({ totalSize: 0, searchItemList: [], source: 'local' });
        }
        var pageNum = Number(opts.pageNum);
        if (!isFinite(pageNum) || pageNum < 1) pageNum = 1;
        pageNum = Math.min(1000, Math.floor(pageNum));
        var pageSize = Number(opts.pageSize);
        if (!isFinite(pageSize) || pageSize < 1) pageSize = 30;
        pageSize = Math.min(MAX_SEARCH_PAGE_SIZE, Math.floor(pageSize));
        var type = cleanToken(opts.type, 4);
        if (!/^[0-9]{1,2}$/.test(type)) type = '1';

        return callPortal('/api/portalCore/v3/searchByName', {
            columnId: '',
            value: query,
            type: type,
            pageSize: pageSize,
            pageNum: pageNum,
            filter: ''
        }).then(function (data) {
            data = data || {};
            var groups = Array.isArray(data.searchItemList) ? data.searchItemList : [];
            var output = [];
            var seen = Object.create(null);
            var items = 0;
            for (var i = 0; i < groups.length; i++) {
                var group = groups[i] || {};
                var raw = Array.isArray(group.itemList) ? group.itemList : [];
                var assets = [];
                for (var j = 0; j < raw.length; j++) {
                    var asset = normalizeAsset(raw[j]);
                    if (!asset || seen[asset.contentId]) continue;
                    seen[asset.contentId] = true;
                    assets.push(asset);
                }
                if (!assets.length) continue;
                items += assets.length;
                var normalized = { itemList: assets };
                var name = cleanText(group.name, 300);
                if (name) normalized.name = name;
                output.push(normalized);
            }
            var total = cleanNumber(data.totalSize);
            if (total === null || total < 0) total = items;
            return {
                totalSize: Math.floor(total),
                searchItemList: output,
                source: 'portal'
            };
        });
    }

    function refreshWarmTabs() {
        var suffixes = Object.keys(tabCache);
        if (!suffixes.length) return Promise.resolve();
        var chain = Promise.resolve();
        suffixes.forEach(function (suffix) {
            chain = chain.then(function () {
                return getTab(suffix, { force: true }).catch(function () {});
            });
        });
        return chain;
    }

    function init() {
        if (stopped || timer) return;
        timer = setInterval(function () {
            if (stopped) return;
            refreshWarmTabs().catch(function () {});
        }, refreshMs);
        if (timer.unref) timer.unref();
    }

    function stop() {
        stopped = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    function status() {
        var tabs = {};
        Object.keys(meta.tabs).forEach(function (key) {
            tabs[key] = {
                rows: meta.tabs[key].rows,
                updatedAt: meta.tabs[key].updatedAt,
                source: meta.tabs[key].source
            };
        });
        return {
            lastOkAt: meta.lastOkAt,
            lastAttemptAt: meta.lastAttemptAt,
            lastError: meta.lastError,
            refreshes: meta.refreshes,
            tabs: tabs,
            shelveCacheEntries: Object.keys(shelveCache).length,
            itemCacheEntries: Object.keys(itemCache).length
        };
    }

    return {
        init: init,
        stop: stop,
        getTab: getTab,
        getHome: getHome,
        getShelveData: getShelvePage,
        getItem: getItem,
        search: search,
        refreshWarmTabs: refreshWarmTabs,
        status: status
    };
}

module.exports = {
    createVodCatalog: createVodCatalog,
    normalizeAsset: normalizeAsset,
    normalizeRow: normalizeRow,
    TAB_SUFFIXES: ['featured', 'movies', 'series', 'kids', 'anime', 'explorar']
};
