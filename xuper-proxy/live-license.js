/**
 * Renovador de catálogo y licencias de TV en vivo por software (sin emulador).
 *
 * Reproduce las consultas que el APK 49920 hace al portal con la identidad
 * real del terminal y el sobre 3DES del cliente (`cdn-refresh.js`):
 *   - v8/active          -> sesión de terminal (solo memoria)
 *   - v6/getLiveData     -> catálogo completo de canales con liveAddressList
 *                           y licencias vigentes (columnId 76182, 3000/página)
 *   - v4/startPlayLive   -> direcciones y licencias frescas de un canal
 *
 * Las licencias y tokens viven SOLO en memoria del proceso; nunca se escriben
 * a disco ni se registran en logs (se registran recuentos, estados y fechas
 * de caducidad). Si el portal falla, `local-portal.js` conserva la captura
 * estática `catalogo-live-clean.json` como último respaldo.
 *
 * Activado/desactivado desde `server.js` con `XUPER_PROXY_LIVE_REFRESH`.
 */
'use strict';

var portal = require('./cdn-refresh');

var PORTAL_CODE = portal.IDENTITY.portalCode;
var CATALOG_COLUMN_ID = 76182;
var LIVE_PAGE_SIZE = 3000;
var MAX_LIVE_PAGES = 10;
var MAX_CHANNEL_CACHE = 500;
var MAX_CHANNEL_CODE_LENGTH = 200;
var MAX_ADDRESS_PLAYCODE = 512;
var MAX_ADDRESS_LICENSE = 4096;
var MAX_TEXT = 1000;

var DEFAULT_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
var DEFAULT_CHANNEL_TTL_MS = 30 * 60 * 1000;
var DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
// El temporizador solo mira si el catálogo ya caducó (sin contacto al portal);
// el TTL de 6 h y la caducidad de las licencias deciden cuándo se pide.
var DEFAULT_REFRESH_MS = 15 * 60 * 1000;
var EXPIRY_MARGIN_MS = 30 * 60 * 1000;

var DEFAULT_HOSTS = portal.DEFAULT_HOSTS;

var IMAGE_URL_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?\/[^\s?#@]+$/i;
var CONTROL_RE = /[\u0000-\u001f\u007f]/;

var ADDRESS_FIELDS = ['cdnType', 'quality', 'tag', 'AVFormat'];
var CHANNEL_TEXT_FIELDS = [
    'showChannelName', 'fixedChannelNumber', 'quality', 'alias', 'keyWords',
    'tags', 'restricted', 'supportBusiness', 'supportVideoType',
    'mosaicChannelList'
];
var CHANNEL_IMAGE_FIELDS = ['posterUrl', 'showIconUrl', 'showPosterUrl'];

function cleanText(value, maxLength) {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (!text) return '';
    if (maxLength && text.length > maxLength) text = text.slice(0, maxLength);
    return text;
}

function cleanNumber(value) {
    if (value === null || typeof value === 'undefined' || value === '') return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
}

function validImageUrl(value) {
    var text = cleanText(value, 512);
    if (!text || !IMAGE_URL_RE.test(text)) return '';
    return text;
}

function sanitizeError(error) {
    if (!error) return 'error';
    if (typeof error === 'string') return error.slice(0, 120);
    var text = error.message || error.error || String(error);
    return String(text).replace(/[\r\n]+/g, ' ').slice(0, 120);
}

// Dirección de canal: solo los seis campos del modelo LiveAddress. Se exige
// playCode y license porque sin ambos el reproductor no puede firmar la señal.
function normalizeLiveAddress(source) {
    if (!source || typeof source !== 'object') return null;
    var playCode = cleanText(source.playCode, MAX_ADDRESS_PLAYCODE);
    var license = cleanText(source.license, MAX_ADDRESS_LICENSE);
    if (!playCode || !license || CONTROL_RE.test(playCode) || CONTROL_RE.test(license)) return null;
    var out = { playCode: playCode, license: license };
    for (var i = 0; i < ADDRESS_FIELDS.length; i++) {
        var key = ADDRESS_FIELDS[i];
        var text = cleanText(source[key], 40);
        if (text) out[key] = text;
    }
    return out;
}

function normalizeAddressList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    for (var i = 0; i < list.length; i++) {
        var address = normalizeLiveAddress(list[i]);
        if (address) output.push(address);
    }
    return output;
}

function normalizePosterList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    for (var i = 0; i < list.length; i++) {
        var poster = list[i];
        if (!poster || typeof poster !== 'object') continue;
        var fileUrl = validImageUrl(poster.fileUrl);
        if (!fileUrl) continue;
        var out = { fileUrl: fileUrl };
        var fileType = cleanText(poster.fileType, 20);
        if (fileType) out.fileType = fileType;
        output.push(out);
    }
    return output;
}

// Canal del portal: proyección a los campos conocidos del modelo Channel, sin
// campos internos ni objetos crudos. Mantiene la forma que consume el front.
function normalizeChannel(source) {
    if (!source || typeof source !== 'object') return null;
    var code = cleanText(source.channelCode, MAX_CHANNEL_CODE_LENGTH);
    if (!code || CONTROL_RE.test(code)) return null;
    var name = cleanText(source.name, 300);
    if (!name) return null;

    var out = { channelCode: code, name: name };
    for (var i = 0; i < CHANNEL_TEXT_FIELDS.length; i++) {
        var key = CHANNEL_TEXT_FIELDS[i];
        var text = cleanText(source[key], key === 'mosaicChannelList' ? 4000 : MAX_TEXT);
        if (text) out[key] = text;
    }
    for (var f = 0; f < CHANNEL_IMAGE_FIELDS.length; f++) {
        var imageKey = CHANNEL_IMAGE_FIELDS[f];
        var imageUrl = validImageUrl(source[imageKey]);
        if (imageUrl) out[imageKey] = imageUrl;
    }

    var channelNumber = cleanNumber(source.channelNumber);
    if (channelNumber !== null) out.channelNumber = channelNumber;
    if (typeof source.isFav === 'boolean') out.isFav = source.isFav;
    if (typeof source.isLock === 'boolean') out.isLock = source.isLock;

    // Pósteres/iconos: solo URLs de imagen públicas sin consulta ni usuario.
    out.posterList = normalizePosterList(source.posterList);
    out.liveAddressList = normalizeAddressList(source.liveAddressList);
    return out;
}

function normalizeChannelList(list) {
    var output = [];
    var seen = Object.create(null);
    if (!Array.isArray(list)) return output;
    for (var i = 0; i < list.length; i++) {
        var channel = normalizeChannel(list[i]);
        if (!channel || seen[channel.channelCode]) continue;
        seen[channel.channelCode] = true;
        output.push(channel);
    }
    return output;
}

// `expired=<segundos>` dentro de la licencia/URL; 0 si no se puede leer.
function expiryOf(value) {
    var m = /(?:^|[?&])expired=(\d+)/.exec(String(value || ''));
    if (!m) return 0;
    var seconds = Number(m[1]);
    return isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function earliestExpiry(addresses) {
    var earliest = 0;
    if (!Array.isArray(addresses)) return 0;
    for (var i = 0; i < addresses.length; i++) {
        var expiry = expiryOf(addresses[i] && addresses[i].license);
        if (expiry > 0 && (!earliest || expiry < earliest)) earliest = expiry;
    }
    return earliest;
}

function earliestCatalogExpiry(channels) {
    var earliest = 0;
    if (!Array.isArray(channels)) return 0;
    for (var i = 0; i < channels.length; i++) {
        var expiry = earliestExpiry(channels[i] && channels[i].liveAddressList);
        if (expiry > 0 && (!earliest || expiry < earliest)) earliest = expiry;
    }
    return earliest;
}

function parseExpireTimeStr(value) {
    var n = cleanNumber(value);
    if (n === null || n <= 0) return 0;
    // El portal lo entrega en segundos; por si llegara en milisegundos.
    return n > 1e12 ? n : n * 1000;
}

function countAddresses(channels) {
    var total = 0;
    if (!Array.isArray(channels)) return 0;
    for (var i = 0; i < channels.length; i++) {
        var list = channels[i] && channels[i].liveAddressList;
        if (Array.isArray(list)) total += list.length;
    }
    return total;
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

// Mismo bean base que `vod-catalog.js`: incluye los campos extra que el
// interceptor del APK (zb/b.java) añade a todo cuerpo JSON.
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
    // portal200001 (version retirada) se supera renovando la sesion por otro
    // host; no es un error de negocio.
    if (code === 'portal200001') return true;
    if (/^portal\d+$/i.test(code)) return false;
    // Sesión de usuario/terminal caducada: el APK la trata como re-login
    // (ac/f1.java y ac/i.java).
    if (code === 'aaa100027' || code === 'aaa100028' || code === 'aaa100029' ||
        code === 'aaa100030' || code === 'aaa100048' || code === 'aaa100083') return true;
    if (/token|login|session|auth/i.test(String(errorMessage || ''))) return true;
    return code === '1' || code === '2' || code === '3' || code === '401' || code === '403';
}

function createLiveLicense(options) {
    options = options || {};
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var transport = typeof options.transport === 'function' ? options.transport : defaultTransport;
    var getPortalHosts = typeof options.getPortalHosts === 'function' ? options.getPortalHosts : null;
    var fallbackHosts = Array.isArray(options.fallbackHosts) && options.fallbackHosts.length
        ? options.fallbackHosts.slice()
        : DEFAULT_HOSTS.slice();
    var now = typeof options.now === 'function' ? options.now : Date.now;

    var catalogTtlMs = Number(options.catalogTtlMs) > 0 ? Number(options.catalogTtlMs) : DEFAULT_CATALOG_TTL_MS;
    var channelTtlMs = Number(options.channelTtlMs) > 0 ? Number(options.channelTtlMs) : DEFAULT_CHANNEL_TTL_MS;
    var sessionTtlMs = Number(options.sessionTtlMs) > 0 ? Number(options.sessionTtlMs) : DEFAULT_SESSION_TTL_MS;
    var refreshMs = Number(options.refreshMs) > 0 ? Number(options.refreshMs) : DEFAULT_REFRESH_MS;

    var session = null;
    var sessionHost = '';
    var sessionAt = 0;
    var sessionInFlight = null;
    var catalogCache = null;
    var catalogInFlight = null;
    var channelCache = Object.create(null);
    var channelInFlight = Object.create(null);
    var meta = {
        lastOkAt: 0,
        lastAttemptAt: 0,
        lastError: '',
        refreshes: 0,
        channelRefreshes: 0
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
                if (!previous) logger('[live-license] sesión software obtenida');
                return result;
            });
        })();
        return sessionInFlight;
    }

    function callPortal(route, fields, acceptCodes, retried) {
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
                if (result && result.ok) {
                    var code = String(result.returnCode);
                    if (code === '0' || (acceptCodes && acceptCodes.indexOf(code) >= 0)) {
                        return { returnCode: code, data: result.data };
                    }
                    if (!retried && isAuthFailure(code, result.errorMessage)) {
                        session = null;
                        return establishSession(true, sessionInfo.host).then(function (renewed) {
                            if (!renewed.ok) {
                                var authError = new Error('sesion_no_disponible');
                                authError.code = 'session_unavailable';
                                throw authError;
                            }
                            return callPortal(route, fields, acceptCodes, true);
                        });
                    }
                    var businessError = new Error('portal_rc_' + code);
                    businessError.returnCode = result.returnCode;
                    throw businessError;
                }
                if (!retried) {
                    session = null;
                    return establishSession(true, sessionInfo.host).then(function (renewed) {
                        if (!renewed.ok) {
                            var retryError = new Error('sesion_no_disponible');
                            retryError.code = 'session_unavailable';
                            throw retryError;
                        }
                        return callPortal(route, fields, acceptCodes, true);
                    });
                }
                var networkError = new Error('portal_' +
                    sanitizeError(result && (result.error || result.status)));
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

    function isCatalogFresh(cache, timestamp) {
        if (!cache || !Array.isArray(cache.channels) || !cache.channels.length) return false;
        if (timestamp - cache.fetchedAt >= catalogTtlMs) return false;
        if (cache.expiresAt && timestamp >= cache.expiresAt - EXPIRY_MARGIN_MS) return false;
        return true;
    }

    function isChannelFresh(entry, timestamp) {
        if (!entry) return false;
        if (timestamp - entry.fetchedAt >= channelTtlMs) return false;
        if (entry.expiresAt && timestamp >= entry.expiresAt - EXPIRY_MARGIN_MS) return false;
        return true;
    }

    function catalogResult(cache, source) {
        return {
            channels: cache.channels,
            source: source,
            updatedAt: cache.fetchedAt,
            expiresAt: cache.expiresAt,
            version: cache.dataVersion,
            dataVersion: cache.dataVersion,
            expireTimeStr: cache.expireTimeStr
        };
    }

    function fetchCatalog(useConditional) {
        var started = now();
        var useVersion = !!(useConditional && catalogCache && catalogCache.dataVersion);
        var version = useVersion ? catalogCache.dataVersion : '';
        var expireStr = useVersion ? String(catalogCache.expireTimeStr || '') : '';
        var collected = [];
        var seen = Object.create(null);
        var rawCount = 0;
        var pageNum = 1;
        var total = 0;
        var dataVersion = '';
        var expireTimeStr = '';

        function fetchPage() {
            var fields = {
                columnId: CATALOG_COLUMN_ID,
                dataVersion: pageNum === 1 ? version : '',
                pageSize: LIVE_PAGE_SIZE,
                pageNum: pageNum,
                expireTimeStr: pageNum === 1 ? expireStr : ''
            };
            return callPortal('/api/portalCore/v6/getLiveData', fields, ['304']).then(function (res) {
                if (res.returnCode === '304') {
                    if (!catalogCache) throw new Error('portal_304_sin_cache');
                    catalogCache.fetchedAt = now();
                    meta.lastOkAt = catalogCache.fetchedAt;
                    meta.lastError = '';
                    meta.refreshes += 1;
                    logger('[live-license] catálogo sin cambios (304)');
                    return catalogResult(catalogCache, 'portal-304');
                }
                var data = res.data || {};
                var list = Array.isArray(data.channelList) ? data.channelList : [];
                rawCount += list.length;
                for (var i = 0; i < list.length; i++) {
                    var channel = normalizeChannel(list[i]);
                    if (!channel || seen[channel.channelCode]) continue;
                    seen[channel.channelCode] = true;
                    collected.push(channel);
                }
                if (pageNum === 1) {
                    dataVersion = cleanText(data.dataVersion, 200);
                    expireTimeStr = cleanText(data.expireTimeStr, 32);
                    var reportedTotal = cleanNumber(data.channelListTotalSize);
                    total = reportedTotal !== null && reportedTotal > 0 ? Math.floor(reportedTotal) : 0;
                }
                var more = total > rawCount || (!total && list.length >= LIVE_PAGE_SIZE);
                if (more && list.length > 0 && pageNum < MAX_LIVE_PAGES) {
                    pageNum += 1;
                    return fetchPage();
                }
                if (!collected.length) throw new Error('catalogo_vacio');

                var fetchedAt = now();
                var expiresAt = earliestCatalogExpiry(collected);
                var expireMs = parseExpireTimeStr(expireTimeStr);
                if (expireMs > 0 && (!expiresAt || expireMs < expiresAt)) expiresAt = expireMs;
                if (!expiresAt) expiresAt = fetchedAt + catalogTtlMs;

                var byCode = Object.create(null);
                for (var c = 0; c < collected.length; c++) {
                    byCode[collected[c].channelCode] = collected[c];
                }
                catalogCache = {
                    channels: collected,
                    byCode: byCode,
                    fetchedAt: fetchedAt,
                    expiresAt: expiresAt,
                    dataVersion: dataVersion,
                    expireTimeStr: expireTimeStr
                };
                meta.lastOkAt = fetchedAt;
                meta.lastError = '';
                meta.refreshes += 1;
                logger('[live-license] catálogo renovado: ' + collected.length +
                    ' canales, ' + countAddresses(collected) + ' direcciones' +
                    (expiresAt ? ' (vence ' + new Date(expiresAt).toISOString() + ')' : '') +
                    ' ms=' + (fetchedAt - started));
                return catalogResult(catalogCache, 'portal');
            });
        }

        return fetchPage();
    }

    function getCatalog(opts) {
        opts = opts || {};
        var timestamp = now();
        if (!opts.force && catalogCache && isCatalogFresh(catalogCache, timestamp)) {
            return Promise.resolve(catalogResult(catalogCache, 'cache'));
        }
        if (catalogInFlight) return catalogInFlight;
        meta.lastAttemptAt = timestamp;
        var canUseVersion = !!(catalogCache && catalogCache.dataVersion &&
            (!catalogCache.expiresAt || timestamp < catalogCache.expiresAt - EXPIRY_MARGIN_MS));
        catalogInFlight = fetchCatalog(canUseVersion && !opts.force).then(function (result) {
            catalogInFlight = null;
            return result;
        }, function (error) {
            catalogInFlight = null;
            meta.lastError = sanitizeError(error);
            logger('[live-license] no se pudo renovar el catálogo (' + meta.lastError + ')');
            if (catalogCache) return catalogResult(catalogCache, 'cache-obsoleta');
            throw error;
        });
        return catalogInFlight;
    }

    function findCatalogChannel(channelCode) {
        if (!catalogCache || !catalogCache.byCode) return null;
        return catalogCache.byCode[channelCode] || null;
    }

    function cleanChannelCode(value) {
        var code = cleanText(value, MAX_CHANNEL_CODE_LENGTH);
        if (!code || CONTROL_RE.test(code)) return '';
        return code;
    }

    function cleanColumnId(value) {
        var columnId = Number(value);
        if (!isFinite(columnId) || columnId <= 0 || Math.floor(columnId) !== columnId) {
            return CATALOG_COLUMN_ID;
        }
        return columnId;
    }

    function getChannel(channelCode, columnId, opts) {
        opts = opts || {};
        var code = cleanChannelCode(channelCode);
        if (!code) return Promise.reject(new Error('canal_invalido'));
        var timestamp = now();
        var cached = channelCache[code];
        if (!opts.force && cached && isChannelFresh(cached, timestamp)) {
            return Promise.resolve({
                name: cached.name,
                liveAddressList: cached.liveAddressList,
                source: 'cache',
                updatedAt: cached.fetchedAt,
                expiresAt: cached.expiresAt
            });
        }
        if (channelInFlight[code]) return channelInFlight[code];

        meta.lastAttemptAt = timestamp;
        var started = timestamp;
        function fallback(error) {
            channelInFlight[code] = null;
            meta.lastError = sanitizeError(error);
            logger('[live-license] no se pudieron renovar las licencias del canal (' +
                meta.lastError + ')');
            if (cached) {
                return {
                    name: cached.name,
                    liveAddressList: cached.liveAddressList,
                    source: 'cache-obsoleta',
                    updatedAt: cached.fetchedAt,
                    expiresAt: cached.expiresAt
                };
            }
            var fromCatalog = findCatalogChannel(code);
            if (fromCatalog) {
                return {
                    name: fromCatalog.name,
                    liveAddressList: fromCatalog.liveAddressList,
                    source: 'catalogo',
                    updatedAt: catalogCache.fetchedAt,
                    expiresAt: catalogCache.expiresAt
                };
            }
            throw error;
        }

        channelInFlight[code] = callPortal('/api/portalCore/v4/startPlayLive', {
            type: '1',
            columnId: cleanColumnId(columnId),
            channelCode: code
        }).then(function (response) {
            var data = (response && response.data) || {};
            var directions = normalizeAddressList(data.liveAddressList);
            if (!directions.length) throw new Error('senal_vacia');
            var fetchedAt = now();
            var expiresAt = earliestExpiry(directions);
            if (!expiresAt) expiresAt = fetchedAt + channelTtlMs;
            var entry = {
                name: cleanText(data.name, 300),
                liveAddressList: directions,
                fetchedAt: fetchedAt,
                expiresAt: expiresAt
            };
            channelCache[code] = entry;
            pruneCache(channelCache, MAX_CHANNEL_CACHE);
            channelInFlight[code] = null;
            meta.lastOkAt = fetchedAt;
            meta.lastError = '';
            meta.channelRefreshes += 1;
            logger('[live-license] licencias de canal renovadas: ' +
                directions.length + ' dirección(es) ms=' + (fetchedAt - started));
            return {
                name: entry.name,
                liveAddressList: directions,
                source: 'portal',
                updatedAt: fetchedAt,
                expiresAt: expiresAt
            };
        }).catch(fallback);
        return channelInFlight[code];
    }

    function refreshWarm() {
        if (!catalogCache) return Promise.resolve();
        if (isCatalogFresh(catalogCache, now())) return Promise.resolve();
        return getCatalog().catch(function () {});
    }

    function init() {
        if (stopped || timer) return;
        timer = setInterval(function () {
            if (stopped) return;
            refreshWarm().catch(function () {});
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
        return {
            lastOkAt: meta.lastOkAt,
            lastAttemptAt: meta.lastAttemptAt,
            lastError: meta.lastError,
            refreshes: meta.refreshes,
            channelRefreshes: meta.channelRefreshes,
            catalog: catalogCache ? {
                channels: catalogCache.channels.length,
                addresses: countAddresses(catalogCache.channels),
                updatedAt: catalogCache.fetchedAt,
                expiresAt: catalogCache.expiresAt
            } : null,
            channelCacheEntries: Object.keys(channelCache).length
        };
    }

    return {
        init: init,
        stop: stop,
        getCatalog: getCatalog,
        getChannel: getChannel,
        refreshWarm: refreshWarm,
        status: status
    };
}

module.exports = {
    createLiveLicense: createLiveLicense,
    normalizeChannel: normalizeChannel,
    normalizeLiveAddress: normalizeLiveAddress,
    normalizeChannelList: normalizeChannelList,
    expiryOf: expiryOf,
    CATALOG_COLUMN_ID: CATALOG_COLUMN_ID
};
