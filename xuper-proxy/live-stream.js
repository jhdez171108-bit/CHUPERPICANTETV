/**
 * Sesiones de reproducción en vivo (Xuper Web): el punto de firma del
 * mismo-origen.
 *
 * El flujo nativo de la APK replica un proxy HLS local que firma cada petición
 * del CDN (Content-Auth). Para el port web el papel lo toma este backend: la
 * app web hace las dos llamadas del portal (v4/startPlayLive y
 * v14/getSlbInfo) con su propia sesión, entrega aquí {playCode, license,
 * cdns} y recibe una URL del MISMO origen que puede llevar al <video>. Este
 * módulo guarda ese contexto SOLO EN MEMORIA (jamás en disco, jamás en los
 * logs) y sirve:
 *
 *   POST /xuper/live/openstream                          → { url, seconds }
 *   GET  /xuper/live/{sid}/playlist.m3u8                 → playlist firmada y reescrita
 *   GET  /xuper/live/{sid}/s/{url en base64url}          → segmento/clave firmada
 *
 * Firma: xuper-proxy/live-sign.js (md5 retocada «sign_o3» del portal, la
 * misma que demuestra el cliente de referencia de la comunidad). Límites
 * anti abuso: solo hosts que pertenecen a la sesión o que la propia playlist
 * descubrió, con TTL y limpieza automática.
 */
'use strict';

var http = require('http');
var https = require('https');
var crypto = require('crypto');
var liveSign = require('./live-sign');

var SIGN_HEADERS_LIMIT = 4;      // CDNs máximo guardadas por sesión
var OPEN_BODY_LIMIT = 16 * 1024; // 16 KiB: el contexto cabe de sobra
var UPSTREAM_TIMEOUT_MS = 12000; // segmento
var PLAYLIST_TIMEOUT_MS = 6000;  // playlist: si el CDN no contesta, se pasa al siguiente
var LIVE_WINDOW_SEGMENTS = 12;   // ventana propia (el portal manda solo 6 = ~30 s)
var MAX_REDIRECTS = 2;

function clampNumber(value, min, max, fallback) {
    var n = Math.trunc(Number(value));
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

// base64url sin relleno para las rutas de segmento.
function base64UrlEncode(value) {
    return Buffer.from(value, 'utf8').toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value) {
    var b64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    return Buffer.from(b64, 'base64').toString('utf8');
}

function createLiveStreamManager(options) {
    options = options || {};
    var logger = options.logger || function () {};
    var sessions = Object.create(null);
    var gcTimer = setInterval(function () {
        var now = Date.now();
        for (var sid in sessions) {
            if (Object.prototype.hasOwnProperty.call(sessions, sid) && sessions[sid].expiresAt <= now) {
                delete sessions[sid];
            }
        }
    }, 30000);
    gcTimer.unref && gcTimer.unref();

    function putSession(sid, session) {
        sessions[sid] = session;
    }

    function getSession(sid) {
        var session = sessions[sid];
        if (!session) return null;
        if (session.expiresAt <= Date.now()) {
            delete sessions[sid];
            return null;
        }
        return session;
    }

    /** GET/POST handler; devuelve true si la ruta es de este módulo. */
    function handle(req, res) {
        var url = String(req.url || '').split('?')[0];
        if (url === '/xuper/live/openstream' && req.method === 'POST') {
            readOpenBody(req, res);
            return true;
        }
        var playlistMatch = /^\/xuper\/live\/([0-9a-f]{24})\/playlist\.m3u8$/.exec(url);
        if (playlistMatch && req.method === 'GET') {
            servePlaylist(playlistMatch[1], res);
            return true;
        }
        var segmentMatch = /^\/xuper\/live\/([0-9a-f]{24})\/s\/([A-Za-z0-9\-_]+)$/.exec(url);
        if (segmentMatch && req.method === 'GET') {
            serveSegment(segmentMatch[1], segmentMatch[2], res);
            return true;
        }
        return false;
    }

    // ---- POST /xuper/live/openstream ------------------------------------------------

    function readOpenBody(req, res) {
        var chunks = [];
        var total = 0;
        var aborted = false;
        req.on('data', function (chunk) {
            if (aborted) return;
            total += chunk.length;
            if (total > OPEN_BODY_LIMIT) {
                aborted = true;
                res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('contexto del canal demasiado grande');
                req.resume();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', function () {
            if (aborted) return;
            openStream(Buffer.concat(chunks).toString('utf8'), res);
        });
        req.on('error', function () {
            if (!aborted) {
                aborted = true;
                res.writeHead(400);
                res.end('lectura interrumpida');
            }
        });
    }

    function openStream(raw, res) {
        var body;
        try {
            body = JSON.parse(raw || '{}');
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('cuerpo no es JSON');
            return;
        }
        var channelCode = String(body.channelCode || '');
        var playCode = String(body.playCode || '');
        var license = String(body.license || '');
        var list = Array.isArray(body.cdns) ? body.cdns : [];
        // Validación dura: host plano (host[:puerto], sin esquema ni ruta) y
        // un authBase con token. Los pares cruzados sí abren pero el par
        // (host, authBase) de cada CDN se tal cual, como la puerta los da.
        var cdns = [];
        for (var i = 0; i < list.length && cdns.length < SIGN_HEADERS_LIMIT; i++) {
            var entry = list[i] || {};
            var host = String(entry.host || '').trim().toLowerCase();
            var authBase = String(entry.authBase || '').trim();
            var scheme = String(entry.scheme || '').toLowerCase() === 'https' ? 'https' : 'http';
            if (!/^[a-z0-9.\-]+(:\d+)?$/.test(host)) continue;
            if (liveSign.tokenOf(authBase) === '') continue;
            // Duplicados por host+esquema: la primera entrada manda.
            var dup = false;
            for (var j = 0; j < cdns.length; j++) {
                if (cdns[j].host === host && cdns[j].scheme === scheme) { dup = true; break; }
            }
            if (dup) continue;
            cdns.push({ host: host, scheme: scheme, authBase: authBase, token: liveSign.tokenOf(authBase) });
        }
        if (!license) {
            res.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('falta la licencia de la señal');
            return;
        }
        if (!playCode) {
            res.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('falta el código de la señal');
            return;
        }
        if (cdns.length === 0) {
            res.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('ningún servidor de vivo con token');
            return;
        }
        var ttl = clampNumber(body.ttlSeconds, 30, 14400, 14400);
        var sid = crypto.randomBytes(12).toString('hex');
        var allowedHosts = Object.create(null);
        for (var c = 0; c < cdns.length; c++) allowedHosts[cdns[c].host] = true;
        putSession(sid, {
            channelCode: channelCode,
            playCode: playCode,
            license: license,
            cdns: cdns,
            allowedHosts: allowedHosts,
            preferredCdn: -1,
            seqOffsets: Object.create(null),
            lastSequence: -1,
            window: [],
            nextSeq: null,
            expiresAt: Date.now() + ttl * 1000
        });
        logger('[live-stream] apertura canal=' + (channelCode ? 'presente' : 'sin') +
            ' cdns=' + cdns.length + ' ttl=' + ttl + 's');
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
            ok: true,
            url: '/xuper/live/' + sid + '/playlist.m3u8',
            seconds: ttl
        }));
    }

    // ---- Upstream                                                                   
                
    /** Cabeceras firmadas para una URL de CDN si la sesión lo permite; null si no. */
    function signForUrl(sid, targetUrl, nowMs) {
        var session = getSession(sid);
        if (!session) return null;
        var headers = liveSign.signedHeaders({
            url: targetUrl,
            license: session.license,
            cdns: session.cdns
        }, nowMs);
        return headers;
    }

    // ---- GET /playlist.m3u8 ---------------------------------------------------------

    // El portal lista varios CDN y no todos sirven todos los canales (alguno
    // responde 404 mientras otro entrega el manifiesto). Se prueban en orden
    // del portal y se queda el primero que devuelva un HLS real. Nunca se
    // registra el host ni la URL firmada; solo el ordinal y el estado.
    function playlistUpstreamUrl(cdn, playCode) {
        var scheme = cdn && cdn.scheme === 'https' ? 'https' : 'http';
        return scheme + '://' + cdn.host + '/live/' + encodeURIComponent(playCode) + '.m3u8';
    }

    function servePlaylist(sid, res) {
        var session = getSession(sid);
        if (!session) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('sesión de reproducción finalizada; vuelve a abrir el canal');
            return;
        }
        // El CDN que ya sirvio esta sesion va primero: los demas del portal
        // pueden responder 404 en cada refresco y solo suman demora.
        var order = [];
        for (var oi = 0; oi < session.cdns.length; oi++) order.push({ cdn: session.cdns[oi], ordinal: oi + 1 });
        if (session.preferredCdn > 0 && session.preferredCdn < order.length) {
            order.unshift(order.splice(session.preferredCdn, 1)[0]);
        }
        var index = 0;
        var lastStatus = 0;

        function finishError(status) {
            if (res.headersSent) return;
            res.writeHead(status || 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(lastStatus
                ? 'la señal respondió ' + lastStatus + ' en los servidores del canal'
                : 'el servidor de vivo no respondió');
        }

        function attempt() {
            if (res.headersSent) return;
            if (index >= order.length) {
                session.preferredCdn = -1;
                finishError(404);
                return;
            }
            var entry = order[index++];
            var ordinal = entry.ordinal;
            var cdn = entry.cdn;
            var targetUrl = playlistUpstreamUrl(cdn, session.playCode);
            var headers = liveSign.signedHeaders({
                url: targetUrl,
                license: session.license,
                cdns: [cdn]
            }, Date.now());
            if (!headers) {
                attempt();
                return;
            }
            var parsed;
            try {
                parsed = new URL(targetUrl);
            } catch (e) {
                attempt();
                return;
            }
            var transport = parsed.protocol === 'https:' ? https : http;
            var request = transport.request(parsed, {
                method: 'GET',
                headers: headers,
                timeout: PLAYLIST_TIMEOUT_MS
            }, function (upstream) {
                if (String(upstream.statusCode).charAt(0) !== '2') {
                    lastStatus = Number(upstream.statusCode) || lastStatus;
                    upstream.resume();
                    logger('[live-stream] playlist CDN #' + ordinal + ' respondió ' +
                        upstream.statusCode + '; se prueba el siguiente');
                    attempt();
                    return;
                }
                var chunks = [];
                var total = 0;
                upstream.on('data', function (chunk) {
                    total += chunk.length;
                    if (chunks.length < 64 && total <= 2 * 1024 * 1024) chunks.push(chunk);
                });
                upstream.on('error', function () {
                    if (!res.headersSent) attempt();
                });
                upstream.on('end', function () {
                    if (res.headersSent) return;
                    var playlist = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
                    if (!/^\s*#EXTM3U/.test(playlist)) {
                        logger('[live-stream] playlist CDN #' + ordinal +
                            ' no era un manifiesto HLS; se prueba el siguiente');
                        attempt();
                        return;
                    }
                    var slot = session.cdns.indexOf(cdn);
                    if (slot >= 0) session.preferredCdn = slot;
                    var body = buildLivePlaylist(sid, session, targetUrl, playlist, slot);
                    res.writeHead(200, {
                        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
                        'Cache-Control': 'no-store'
                    });
                    res.end(body);
                });
            });
            request.on('timeout', function () {
                request.destroy(new Error('playlist timeout'));
            });
            request.on('error', function () {
                logger('[live-stream] playlist CDN #' + ordinal +
                    ' sin respuesta; se prueba el siguiente');
                attempt();
            });
            request.end();
        }

        attempt();
    }

    function segmentKey(url) {
        var raw = String(url || '').split('#')[0];
        var q = raw.indexOf('?');
        var path = q >= 0 ? raw.slice(0, q) : raw;
        var name = path.slice(path.lastIndexOf('/') + 1) || path;
        return q >= 0 ? name + raw.slice(q) : name;
    }

    function approveHost(session, url) {
        var host = liveSign.authorityOf(url);
        if (!host) return;
        var normalized = liveSign.normalizeAuthority(host);
        if (session.allowedHosts[normalized] !== true) {
            session.allowedHosts[normalized] = true;
            logger('[live-stream] clase de host nueva aprobada en la lista de reproducción de la sesión');
        }
    }

    function parseUpstreamSegments(playlistUrl, playlist) {
        var lines = String(playlist || '').split('\n');
        var out = [];
        var duration = null;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].replace(/\r$/, '').trim();
            if (line === '') continue;
            var ext = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
            if (ext) { duration = parseFloat(ext[1]); continue; }
            if (line.charAt(0) === '#') continue;
            var absolute = absoluteUrl(line, playlistUrl);
            if (!absolute) { duration = null; continue; }
            out.push({ url: absolute, key: segmentKey(absolute), duration: duration !== null && isFinite(duration) && duration > 0 ? duration : 0 });
            duration = null;
        }
        return out;
    }

    /**
     * Playlist propia con ventana deslizante. El manifiesto del portal trae
     * solo 6 segmentos (~30 s: igual que el buffer de Roku, asi que el
     * siguiente segmento caduca antes de pedirlo) y numera la secuencia de
     * forma erratica (saltos de +2139 y retrocesos). Aqui se guardan los
     * ultimos LIVE_WINDOW_SEGMENTS segmentos vistos y cada uno nuevo recibe un
     * numero correlativo estable (+1), como cualquier HLS en vivo normal.
     */
    function buildLivePlaylist(sid, session, playlistUrl, playlist, slot) {
        if (/^#EXT-X-(?:KEY|MAP|BYTERANGE|DISCONTINUITY|I-FRAMES-ONLY)/mi.test(playlist)) {
            var fallback = playlist;
            var rawSeq = parseMediaSequence(fallback);
            if (rawSeq !== null && slot >= 0) {
                var mapped = continuousSequence(session, slot, rawSeq);
                if (mapped !== rawSeq) fallback = fallback.replace(/(#EXT-X-MEDIA-SEQUENCE:\s*)\d+/i, '$1' + mapped);
            }
            return rewritePlaylist(sid, session, playlistUrl, fallback);
        }
        var parsed = parseUpstreamSegments(playlistUrl, playlist);
        if (!parsed.length) return rewritePlaylist(sid, session, playlistUrl, playlist);
        if (session.nextSeq === null) {
            var firstSeq = parseMediaSequence(playlist);
            session.nextSeq = firstSeq === null ? 0 : firstSeq;
        }
        var window = session.window;
        for (var i = 0; i < parsed.length; i++) {
            var seg = parsed[i];
            var seen = false;
            for (var w = 0; w < window.length; w++) {
                if (window[w].key === seg.key) { seen = true; break; }
            }
            if (seen) continue;
            window.push({
                key: seg.key,
                url: seg.url,
                duration: seg.duration || (window.length ? window[window.length - 1].duration : 5),
                seq: session.nextSeq++
            });
        }
        while (window.length > LIVE_WINDOW_SEGMENTS) window.shift();
        if (!window.length) return rewritePlaylist(sid, session, playlistUrl, playlist);
        var maxDuration = 0;
        for (var d = 0; d < window.length; d++) {
            if (window[d].duration > maxDuration) maxDuration = window[d].duration;
        }
        var upstreamTarget = Number((/#EXT-X-TARGETDURATION:\s*(\d+)/i.exec(playlist) || [])[1] || 0);
        var target = Math.max(1, Math.round(maxDuration), upstreamTarget);
        var out = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:' + window[0].seq, '#EXT-X-TARGETDURATION:' + target];
        for (var j = 0; j < window.length; j++) {
            approveHost(session, window[j].url);
            out.push('#EXTINF:' + window[j].duration.toFixed(3) + ', no desc');
            out.push('/xuper/live/' + sid + '/s/' + base64UrlEncode(window[j].url));
        }
        return out.join('\n') + '\n';
    }

    function parseMediaSequence(text) {
        var m = /#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i.exec(String(text || ''));
        return m ? Number(m[1]) : null;
    }

    /**
     * La secuencia de medios solo puede crecer (RFC 8216). Cada CDN del portal
     * numera a su manera y el mismo CDN a veces retrocede un numero; al pasar
     * de un CDN a otro se desfasa para que el reproductor (Roku) nunca reciba
     * una secuencia menor que la anterior.
     */
    function continuousSequence(session, slot, upstreamSeq) {
        if (!Object.prototype.hasOwnProperty.call(session.seqOffsets, slot)) {
            session.seqOffsets[slot] = session.lastSequence >= 0
                ? Math.max(0, session.lastSequence + 1 - upstreamSeq)
                : 0;
        }
        var mapped = upstreamSeq + session.seqOffsets[slot];
        if (session.lastSequence >= 0 && mapped < session.lastSequence) {
            if (mapped >= session.lastSequence - 3) {
                mapped = session.lastSequence;
            } else {
                session.seqOffsets[slot] += session.lastSequence + 1 - mapped;
                mapped = upstreamSeq + session.seqOffsets[slot];
            }
        }
        session.lastSequence = mapped;
        return mapped;
    }

    /**
     * Reescritura del playlist: cada URL de segmento/clave/mapa se convierte
     * en una ruta del mismo origen («/s/» + base64url de la URL absoluta).
     * Los hosts nuevos que la señal menciona se aprueban para esta sesión
     * (sin ellos el stream real se rompe con playlists de servidores mixtos).
     */
    function rewritePlaylist(sid, session, playlistUrl, playlist) {
        var lines = String(playlist || '').split('\n');
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var trimmed = line.replace(/\r$/, '');
            var plainUrl = '';
            var marker = '';
            if (trimmed === '') { out.push(line); continue; }
            if (trimmed.charAt(0) === '#') {
                var uriMatch = /(URI="([^"]+)")/.exec(trimmed);
                if (uriMatch) {
                    marker = uriMatch[2];
                    plainUrl = marker.replace(/&amp;/g, '&');
                } else {
                    out.push(line);
                    continue;
                }
            } else {
                plainUrl = trimmed;
            }
            if (!plainUrl) { out.push(line); continue; }
            var absolute = absoluteUrl(plainUrl, playlistUrl);
            if (!absolute) { out.push(line); continue; }
            var host = liveSign.authorityOf(absolute);
            if (host) {
                var normalized = liveSign.normalizeAuthority(host);
                if (session.allowedHosts[normalized] !== true) {
                    // Los hosts que la propia señal menciona quedan aprobados
                    // para ESTA sesión (sin los playlists mixtos se rompen).
                    // Sin credenciales: el log nunca nombra el host.
                    session.allowedHosts[normalized] = true;
                    logger('[live-stream] clase de host nueva aprobada en la lista de reproducción de la sesión');
                }
            }
            var proxied = '/xuper/live/' + sid + '/s/' + base64UrlEncode(absolute);
            if (trimmed.charAt(0) === '#') {
                out.push(line.replace(marker, proxied));
            } else {
                out.push(proxied);
            }
        }
        return normalizePlaylist(out).join('\n');
    }

    /**
     * Deja el playlist con lo que exige la especificacion HLS y sin lo
     * propietario de la APK: fuera #EXT-SEGMENT (rangos del reproductor
     * chino) y #EXT-X-ALLOW-CACHE (legado), y #EXT-X-TARGETDURATION nunca
     * menor que el #EXTINF mas largo (la senal a veces manda 6.006 con
     * objetivo 5 y los reproductores estrictos, como Roku, cortan).
     */
    function normalizePlaylist(lines) {
        var out = [];
        var maxDuration = 0;
        var targetIndex = -1;
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var trimmed = line.replace(/\r$/, '');
            if (/^#EXT-SEGMENT:/i.test(trimmed)) continue;
            if (/^#EXT-X-ALLOW-CACHE:/i.test(trimmed)) continue;
            if (/^#EXT-X-TARGETDURATION:/i.test(trimmed)) {
                targetIndex = out.length;
                out.push(trimmed);
                continue;
            }
            var ext = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(trimmed);
            if (ext) {
                var duration = parseFloat(ext[1]);
                if (isFinite(duration) && duration > maxDuration) maxDuration = duration;
            }
            out.push(trimmed);
        }
        if (maxDuration > 0) {
            var wanted = Math.max(1, Math.round(maxDuration));
            if (targetIndex >= 0) {
                var current = Number((/^#EXT-X-TARGETDURATION:\s*([0-9]+)/i.exec(out[targetIndex]) || [])[1] || 0);
                if (wanted > current) out[targetIndex] = '#EXT-X-TARGETDURATION:' + wanted;
            } else {
                out.splice(1, 0, '#EXT-X-TARGETDURATION:' + wanted);
            }
        }
        return out;
    }

    function absoluteUrl(value, base) {
        value = String(value).trim();
        if (value === '') return '';
        try {
            return new URL(value, base).toString();
        } catch (e) {
            return '';
        }
    }

    // ---- GET /s/{b64} ---------------------------------------------------------------

    function serveSegment(sid, encodedUrl, res) {
        var session = getSession(sid);
        if (!session) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('sesión de reproducción finalizada');
            return;
        }
        var targetUrl = base64UrlDecode(encodedUrl);
        var authority = liveSign.authorityOf(targetUrl);
        if (!authority) {
            res.writeHead(400);
            res.end('segmento no identificable');
            return;
        }
        if (session.allowedHosts[liveSign.normalizeAuthority(authority)] !== true) {
            res.writeHead(403);
            res.end('host fuera de la sesión de reproducción');
            return;
        }
        var headers = signForUrl(sid, targetUrl, Date.now());
        if (!headers) {
            res.writeHead(500);
            res.end('sin firma posible para el segmento');
            return;
        }
        fetchUpstreamWithRedirect(targetUrl, headers, res, sid, 0);
    }

    function fetchUpstreamWithRedirect(targetUrl, headers, res, sid, depth) {
        var parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            res.writeHead(500);
            res.end('URL de segmento no válida');
            return;
        }
        var transport = parsed.protocol === 'https:' ? https : http;
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            var location = upstream.headers.location;
            if (String(upstream.statusCode).charAt(0) === '3' && location && depth < MAX_REDIRECTS) {
                upstream.resume();
                var absolute = absoluteUrl(location, targetUrl);
                if (absolute) {
                    var nextAuthority = liveSign.normalizeAuthority(liveSign.authorityOf(absolute));
                    if (nextAuthority && getSession(sid) &&
                        getSession(sid).allowedHosts[nextAuthority] === true) {
                        fetchUpstreamWithRedirect(absolute, headers, res, sid, depth + 1);
                        return;
                    }
                }
                res.writeHead(502);
                res.end('redirección del CDN fuera de la sesión');
                return;
            }
            var segmentHeaders = {
                'Content-Type': upstream.headers['content-type'] || 'video/mp2t',
                'Cache-Control': 'no-store'
            };
            if (upstream.headers['content-length']) segmentHeaders['Content-Length'] = upstream.headers['content-length'];
            res.writeHead(upstream.statusCode, segmentHeaders);
            upstream.on('error', function () { try { res.end(); } catch (_e) {} });
            upstream.pipe(res);
        });
        request.on('timeout', function () {
            request.destroy(new Error('segmento timeout'));
        });
        request.on('error', function (error) {
            if (res.headersSent) {
                try { res.end(); } catch (_e2) {}
                return;
            }
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('el servidor de vivo no respondió: ' + (error && error.message ? error.message : 'error'));
        });
        request.end();
    }

    function tally() {
        var count = 0;
        for (var key in sessions) {
            if (Object.prototype.hasOwnProperty.call(sessions, key)) count++;
        }
        return count;
    }

    return {
        handle: handle,
        openStream: openStream,
        sessionCount: tally
    };
}

module.exports = { createLiveStreamManager: createLiveStreamManager };
