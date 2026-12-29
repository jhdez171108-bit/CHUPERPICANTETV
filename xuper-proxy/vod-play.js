/**
 * Reproducción VOD por software (sin emulador Android).
 *
 * Reproduce las dos consultas que el APK 49920 hace al portal para reproducir
 * un título, con la identidad real del terminal y el sobre 3DES del cliente
 * (`cdn-refresh.js`):
 *   - v8/active            -> sesión de terminal (solo memoria)
 *   - v10/startPlayVOD     -> pistas (episodeList[].totalMovieList[].movieList[])
 *                            con su licencia vigente por pista
 *   - v14/getSlbInfo       -> CDN «vod» con su Content-Auth («free», cfl)
 *
 * Solo se proyectan los campos conocidos: contentId de la pista, formato,
 * códec, calidad, audio y licencias. Cualquier campo interno del portal queda
 * fuera. Las respuestas se cachean en memoria con TTL acotado por la caducidad
 * de las propias licencias/URLs; si el portal falla se devuelve la última
 * copia en memoria (marcada como obsoleta) y, si no hay ninguna, se propaga el
 * error para que `local-portal.js` responda de forma honesta.
 *
 * Privacidad: userToken, licencias y Content-Auth viven SOLO en memoria del
 * proceso; nunca se escriben a disco ni se registran en logs (solo recuentos,
 * estados y fechas de caducidad).
 *
 * Activado/desactivado desde `server.js` con XUPER_PROXY_VOD_PLAY_REFRESH.
 */
'use strict';

var portal = require('./cdn-refresh');

var PORTAL_CODE = portal.IDENTITY.portalCode;
var MAX_PLAY_CACHE = 200;
var MAX_LICENSE_LENGTH = 4096;
var MAX_AUTH_LENGTH = 8192;
var MAX_ADDRESS_LENGTH = 300;
var MAX_TEXT_LENGTH = 800;
var MAX_MOVIES_PER_GROUP = 64;
var MAX_GROUPS_PER_EPISODE = 32;
var MAX_EPISODES = 32;
var MAX_LICENSES_PER_MOVIE = 8;
var MAX_SLB_CDNS = 32;
var MAX_SLB_URLS = 8;
var MAX_OPTIONAL_TRACK_FIELD = 120;

var DEFAULT_PLAY_TTL_MS = 30 * 60 * 1000;
var DEFAULT_SLB_TTL_MS = 30 * 60 * 1000;
var DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
var DEFAULT_REFRESH_MS = 15 * 60 * 1000;
var DEFAULT_INVALID_TIME = 14400;
var EXPIRY_MARGIN_MS = 5 * 60 * 1000;

var DEFAULT_HOSTS = portal.DEFAULT_HOSTS;

var CONTENT_ID_RE = /^[a-z0-9_-]{1,80}$/i;
var CONTROL_RE = /[\u0000-\u001f\u007f]/;
var ADDRESS_RE = /^(?:https?:\/\/)?[a-z0-9.-]+(?::\d+)?(?:\/[^\s?#]*)?$/i;
var CFL_RE = /(?:^|[?&])sign_type=cfl(?:&|$)/;

function cleanText(value, maxLength) {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (!text || CONTROL_RE.test(text)) return '';
    if (maxLength && text.length > maxLength) text = text.slice(0, maxLength);
    return text;
}

function cleanToken(value, maxLength) {
    var text = cleanText(value, maxLength || 40);
    return /^[a-z0-9_-]+$/i.test(text) ? text : '';
}

// Licencia/Content-Auth: cadena opaca (querystring) sin controles ni saltos.
// No se valida su contenido semántico, solo que sea transportable.
function cleanOpaque(value, maxLength) {
    var text = String(value === undefined || value === null ? '' : value).trim();
    if (!text || text.length > maxLength || CONTROL_RE.test(text)) return '';
    return text;
}

function cleanAddress(value) {
    var text = cleanText(value, MAX_ADDRESS_LENGTH);
    if (!text || !ADDRESS_RE.test(text)) return '';
    return text;
}

function cleanContentId(value) {
    var text = cleanText(value, 80);
    return CONTENT_ID_RE.test(text) ? text : '';
}

function cleanNumber(value) {
    if (value === null || typeof value === 'undefined' || value === '') return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
}

function sanitizeError(error) {
    if (!error) return 'error';
    if (typeof error === 'string') return error.slice(0, 120);
    var text = error.message || error.error || String(error);
    return String(text).replace(/[\r\n]+/g, ' ').slice(0, 120);
}

// `expired=<segundos>` dentro de una licencia o URL firmada; 0 si no existe o
// no representa una fecha válida (evita RangeError al formatear la caducidad).
function expiryOf(value) {
    var m = /(?:^|[?&])expired=(\d+)/.exec(String(value || ''));
    if (!m) return 0;
    var seconds = Number(m[1]);
    if (!isFinite(seconds) || seconds <= 0) return 0;
    var ms = seconds * 1000;
    if (!isFinite(ms) || ms > 8640000000000000) return 0;
    return ms;
}

function normalizeLicenseList(list) {
    var output = [];
    if (!Array.isArray(list)) return output;
    var seen = Object.create(null);
    for (var i = 0; i < list.length && output.length < MAX_LICENSES_PER_MOVIE; i++) {
        var entry = list[i];
        if (!entry || typeof entry !== 'object') continue;
        var license = cleanOpaque(entry.license, MAX_LICENSE_LENGTH);
        if (!license || seen[license]) continue;
        seen[license] = true;
        var out = { license: license };
        var tag = cleanToken(entry.tag, 20);
        if (tag) out.tag = tag;
        output.push(out);
    }
    return output;
}

// Proyección explícita de una pista: nunca se devuelve el objeto del portal.
function normalizeTrack(source) {
    if (!source || typeof source !== 'object') return null;
    var contentId = cleanContentId(source.contentId);
    if (!contentId) return null;
    var track = {
        contentId: contentId,
        licenseList: normalizeLicenseList(source.licenseList)
    };
    var videoFormat = cleanToken(source.videoFormat, 16).toLowerCase();
    if (videoFormat) track.videoFormat = videoFormat;
    var encodeFormat = cleanToken(source.encodeFormat, 16).toLowerCase();
    if (encodeFormat) track.encodeFormat = encodeFormat;
    var quality = cleanText(source.quality, 40);
    if (quality) track.quality = quality;
    var audioInfo = cleanText(source.audioInfo, MAX_OPTIONAL_TRACK_FIELD);
    if (audioInfo) track.audioInfo = audioInfo;
    return track;
}

// episodeList[].totalMovieList[].movieList[] → solo las pistas conocidas.
function normalizePlayData(source) {
    if (!source || typeof source !== 'object') return null;
    var episodes = Array.isArray(source.episodeList) ? source.episodeList : [];
    var output = [];
    for (var e = 0; e < episodes.length && output.length < MAX_EPISODES; e++) {
        var episode = episodes[e];
        if (!episode || typeof episode !== 'object') continue;
        var groups = Array.isArray(episode.totalMovieList) ? episode.totalMovieList : [];
        var outGroups = [];
        for (var g = 0; g < groups.length && outGroups.length < MAX_GROUPS_PER_EPISODE; g++) {
            var group = groups[g];
            if (!group || typeof group !== 'object') continue;
            var movies = Array.isArray(group.movieList) ? group.movieList : [];
            var outMovies = [];
            for (var m = 0; m < movies.length && outMovies.length < MAX_MOVIES_PER_GROUP; m++) {
                var track = normalizeTrack(movies[m]);
                if (track) outMovies.push(track);
            }
            if (!outMovies.length) continue;
            var outGroup = { movieList: outMovies };
            var groupQuality = cleanText(group.quality, 40);
            if (groupQuality) outGroup.quality = groupQuality;
            outGroups.push(outGroup);
        }
        if (!outGroups.length) continue;
        var outEpisode = { totalMovieList: outGroups };
        var episodeNumber = cleanNumber(episode.episodeNumber);
        if (episodeNumber !== null) outEpisode.episodeNumber = episodeNumber;
        var episodeName = cleanText(episode.name, 300);
        if (episodeName) outEpisode.name = episodeName;
        output.push(outEpisode);
    }
    if (!output.length) return null;
    return { episodeList: output };
}

function countTracks(data) {
    var total = 0;
    if (!data || !Array.isArray(data.episodeList)) return 0;
    for (var e = 0; e < data.episodeList.length; e++) {
        var groups = data.episodeList[e] && data.episodeList[e].totalMovieList;
        if (!Array.isArray(groups)) continue;
        for (var g = 0; g < groups.length; g++) {
            var movies = groups[g] && groups[g].movieList;
            if (Array.isArray(movies)) total += movies.length;
        }
    }
    return total;
}

function earliestPlayExpiry(data) {
    var earliest = 0;
    if (!data || !Array.isArray(data.episodeList)) return 0;
    for (var e = 0; e < data.episodeList.length; e++) {
        var groups = data.episodeList[e] && data.episodeList[e].totalMovieList;
        if (!Array.isArray(groups)) continue;
        for (var g = 0; g < groups.length; g++) {
            var movies = groups[g] && groups[g].movieList;
            if (!Array.isArray(movies)) continue;
            for (var m = 0; m < movies.length; m++) {
                var licenses = movies[m] && movies[m].licenseList;
                if (!Array.isArray(licenses)) continue;
                for (var l = 0; l < licenses.length; l++) {
                    var expiry = expiryOf(licenses[l] && licenses[l].license);
                    if (expiry > 0 && (!earliest || expiry < earliest)) earliest = expiry;
                }
            }
        }
    }
    return earliest;
}

// CDN «vod» del SLB: main/spare y url_list (tag/sign_type/url) sin campos
// internos. Se descartan entradas sin dirección o sin Content-Auth.
function normalizeVodSlb(source) {
    var list = source && Array.isArray(source.cdn_list) ? source.cdn_list : [];
    var cdns = [];
    for (var i = 0; i < list.length && cdns.length < MAX_SLB_CDNS; i++) {
        var cdn = list[i];
        if (!cdn || typeof cdn !== 'object') continue;
        if (String(cdn.tag || '').toLowerCase() !== 'vod') continue;
        var spare = cleanAddress(cdn.spared_addr);
        var main = cleanAddress(cdn.main_addr);
        if (!main && spare) main = spare;
        if (!main) continue;
        var urls = Array.isArray(cdn.url_list) ? cdn.url_list : [];
        var outUrls = [];
        for (var u = 0; u < urls.length && outUrls.length < MAX_SLB_URLS; u++) {
            var entry = urls[u];
            if (!entry || typeof entry !== 'object') continue;
            var url = cleanOpaque(entry.url, MAX_AUTH_LENGTH);
            if (!url || /\s/.test(url)) continue;
            var outEntry = {
                tag: (cleanToken(entry.tag, 20) || 'free').toLowerCase(),
                url: url
            };
            var signType = cleanToken(entry.sign_type, 20).toLowerCase();
            if (!signType && CFL_RE.test(url)) signType = 'cfl';
            if (signType) outEntry.sign_type = signType;
            outUrls.push(outEntry);
        }
        if (!outUrls.length) continue;
        var outCdn = {
            tag: 'vod',
            main_addr: main,
            url_list: outUrls
        };
        if (spare) outCdn.spared_addr = spare;
        cdns.push(outCdn);
    }
    var invalidTime = String(source && source.invalidTime !== undefined && source.invalidTime !== null
        ? source.invalidTime : DEFAULT_INVALID_TIME);
    if (!/^\d+$/.test(invalidTime) || Number(invalidTime) <= 0) {
        invalidTime = String(DEFAULT_INVALID_TIME);
    }
    return { cdn_list: cdns, invalidTime: invalidTime };
}

function earliestSlbExpiry(cdns) {
    var earliest = 0;
    if (!Array.isArray(cdns)) return 0;
    for (var i = 0; i < cdns.length; i++) {
        var urls = cdns[i] && cdns[i].url_list;
        if (!Array.isArray(urls)) continue;
        for (var u = 0; u < urls.length; u++) {
            var expiry = expiryOf(urls[u] && urls[u].url);
            if (expiry > 0 && (!earliest || expiry < earliest)) earliest = expiry;
        }
    }
    return earliest;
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

// Mismo bean base que vod-catalog.js / live-license.js.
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
    if (code === 'aaa100027' || code === 'aaa100028' || code === 'aaa100029' ||
        code === 'aaa100030' || code === 'aaa100048' || code === 'aaa100083') return true;
    if (/token|login|session|auth/i.test(String(errorMessage || ''))) return true;
    return code === '1' || code === '2' || code === '3' || code === '401' || code === '403';
}

function createVodPlay(options) {
    options = options || {};
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var transport = typeof options.transport === 'function' ? options.transport : defaultTransport;
    var getPortalHosts = typeof options.getPortalHosts === 'function' ? options.getPortalHosts : null;
    var fallbackHosts = Array.isArray(options.fallbackHosts) && options.fallbackHosts.length
        ? options.fallbackHosts.slice()
        : DEFAULT_HOSTS.slice();
    var now = typeof options.now === 'function' ? options.now : Date.now;

    var playTtlMs = Number(options.playTtlMs) > 0 ? Number(options.playTtlMs) : DEFAULT_PLAY_TTL_MS;
    var slbTtlMs = Number(options.slbTtlMs) > 0 ? Number(options.slbTtlMs) : DEFAULT_SLB_TTL_MS;
    var sessionTtlMs = Number(options.sessionTtlMs) > 0 ? Number(options.sessionTtlMs) : DEFAULT_SESSION_TTL_MS;
    var refreshMs = Number(options.refreshMs) > 0 ? Number(options.refreshMs) : DEFAULT_REFRESH_MS;
    var expiryMarginMs = Number(options.expiryMarginMs) >= 0
        ? Number(options.expiryMarginMs) : EXPIRY_MARGIN_MS;

    var session = null;
    var sessionHost = '';
    var sessionAt = 0;
    var sessionInFlight = null;
    var playCache = Object.create(null);
    var playInFlight = Object.create(null);
    var slbCache = null;
    var slbInFlight = null;
    var meta = {
        lastOkAt: 0,
        lastAttemptAt: 0,
        lastError: '',
        playRefreshes: 0,
        slbRefreshes: 0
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
                if (!previous) logger('[vod-play] sesión software obtenida');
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
                        return establishSession(true, sessionInfo.host).then(function (renewed) {
                            if (!renewed.ok) {
                                var authError = new Error('sesion_no_disponible');
                                authError.code = 'session_unavailable';
                                throw authError;
                            }
                            return callPortal(route, fields, true);
                        });
                    }
                    var businessError = new Error('portal_rc_' + String(result.returnCode));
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
                        return callPortal(route, fields, true);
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

    function playResult(entry, source) {
        return {
            data: entry.data,
            source: source,
            updatedAt: entry.fetchedAt,
            expiresAt: entry.expiresAt
        };
    }

    function isPlayFresh(entry, timestamp) {
        if (!entry) return false;
        return timestamp < entry.expiresAt - expiryMarginMs;
    }

    function getPlay(params, opts) {
        opts = opts || {};
        var contentId = cleanContentId(params && params.contentId);
        if (!contentId) return Promise.reject(new Error('contentId_invalido'));
        var seriesId = '';
        var rawSeries = params && params.seriesContentId !== undefined && params.seriesContentId !== null
            ? String(params.seriesContentId).trim() : '';
        if (rawSeries) {
            seriesId = cleanContentId(rawSeries);
            if (!seriesId) return Promise.reject(new Error('seriesContentId_invalido'));
        }
        var cacheKey = contentId + '|' + seriesId;
        var timestamp = now();
        var cached = playCache[cacheKey];
        if (!opts.force && cached && isPlayFresh(cached, timestamp)) {
            return Promise.resolve(playResult(cached, 'cache'));
        }
        if (playInFlight[cacheKey]) return playInFlight[cacheKey];
        meta.lastAttemptAt = timestamp;
        var started = timestamp;

        playInFlight[cacheKey] = callPortal('/api/portalCore/v10/startPlayVOD', {
            columnId: 0,
            contentId: contentId,
            seriesContentId: seriesId,
            type: '1',
            startTime: 0,
            authType: ''
        }).then(function (data) {
            var normalized = normalizePlayData(data);
            if (!normalized) throw new Error('sin_pistas');
            var fetchedAt = now();
            var expiresAt = fetchedAt + playTtlMs;
            var licenseExpiry = earliestPlayExpiry(normalized);
            if (licenseExpiry > 0 && licenseExpiry < expiresAt) expiresAt = licenseExpiry;
            var entry = {
                data: normalized,
                fetchedAt: fetchedAt,
                expiresAt: expiresAt
            };
            playCache[cacheKey] = entry;
            pruneCache(playCache, MAX_PLAY_CACHE);
            playInFlight[cacheKey] = null;
            meta.lastOkAt = fetchedAt;
            meta.lastError = '';
            meta.playRefreshes += 1;
            logger('[vod-play] pistas renovadas: ' + countTracks(normalized) + ' pista(s), ' +
                normalized.episodeList.length + ' episodio(s)' +
                (licenseExpiry > 0 ? ' (licencia vence ' + new Date(licenseExpiry).toISOString() + ')' : '') +
                ' ms=' + (fetchedAt - started));
            return playResult(entry, 'portal');
        }).catch(function (error) {
            playInFlight[cacheKey] = null;
            meta.lastError = sanitizeError(error);
            logger('[vod-play] no se pudieron obtener las pistas (' + meta.lastError + ')');
            if (cached) return playResult(cached, 'cache-obsoleta');
            throw error;
        });
        return playInFlight[cacheKey];
    }

    function slbResult(entry, source) {
        return {
            cdn_list: entry.data.cdn_list,
            invalidTime: entry.data.invalidTime,
            source: source,
            updatedAt: entry.fetchedAt,
            expiresAt: entry.expiresAt
        };
    }

    function isSlbFresh(entry, timestamp) {
        if (!entry) return false;
        return timestamp < entry.expiresAt - expiryMarginMs;
    }

    function getSlb(opts) {
        opts = opts || {};
        var timestamp = now();
        if (!opts.force && slbCache && isSlbFresh(slbCache, timestamp)) {
            return Promise.resolve(slbResult(slbCache, 'cache'));
        }
        if (slbInFlight) return slbInFlight;
        meta.lastAttemptAt = timestamp;
        var started = timestamp;
        slbInFlight = callPortal('/api/portalCore/v14/getSlbInfo', {
            type: 'merge',
            encMediaSupported: 1,
            liveCodeList: [PORTAL_CODE + '_live'],
            appParams: '',
            pipFlag: '0'
        }).then(function (data) {
            var normalized = normalizeVodSlb(data);
            if (!normalized.cdn_list.length) throw new Error('slb_sin_cdn_vod');
            var fetchedAt = now();
            var declaredMs = Number(normalized.invalidTime) * 1000;
            var expiresAt = fetchedAt + slbTtlMs;
            if (declaredMs > 0 && fetchedAt + declaredMs < expiresAt) expiresAt = fetchedAt + declaredMs;
            var urlExpiry = earliestSlbExpiry(normalized.cdn_list);
            if (urlExpiry > 0 && urlExpiry < expiresAt) expiresAt = urlExpiry;
            var entry = {
                data: normalized,
                fetchedAt: fetchedAt,
                expiresAt: expiresAt
            };
            slbCache = entry;
            slbInFlight = null;
            meta.lastOkAt = fetchedAt;
            meta.lastError = '';
            meta.slbRefreshes += 1;
            logger('[vod-play] CDN VOD renovado: ' + normalized.cdn_list.length +
                ' entrada(s), invalidTime=' + normalized.invalidTime +
                ' (vence ' + new Date(expiresAt).toISOString() + ') ms=' + (fetchedAt - started));
            return slbResult(entry, 'portal');
        }).catch(function (error) {
            slbInFlight = null;
            meta.lastError = sanitizeError(error);
            logger('[vod-play] no se pudo renovar la CDN VOD (' + meta.lastError + ')');
            if (slbCache) return slbResult(slbCache, 'cache-obsoleta');
            throw error;
        });
        return slbInFlight;
    }

    function refreshWarm() {
        if (!slbCache) return Promise.resolve();
        if (isSlbFresh(slbCache, now())) return Promise.resolve();
        return getSlb().catch(function () {});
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
            playRefreshes: meta.playRefreshes,
            slbRefreshes: meta.slbRefreshes,
            playCacheEntries: Object.keys(playCache).length,
            slb: slbCache ? {
                cdns: slbCache.data.cdn_list.length,
                updatedAt: slbCache.fetchedAt,
                expiresAt: slbCache.expiresAt
            } : null
        };
    }

    return {
        init: init,
        stop: stop,
        getPlay: getPlay,
        getSlb: getSlb,
        refreshWarm: refreshWarm,
        status: status
    };
}

module.exports = {
    createVodPlay: createVodPlay,
    normalizePlayData: normalizePlayData,
    normalizeVodSlb: normalizeVodSlb,
    expiryOf: expiryOf
};
