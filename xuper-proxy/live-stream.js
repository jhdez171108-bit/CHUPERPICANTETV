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
var UPSTREAM_TIMEOUT_MS = 12000; // segmento: espera sin datos
var PLAYLIST_TIMEOUT_MS = 3000;  // playlist: espera por CDN en cada ronda (se preguntan a la vez)
var PLAYLIST_DEADLINE_MS = 7000; // presupuesto total para hallar un CDN con señal
var PLAYLIST_STALE_MS = 60000;   // si todos los CDN fallan, se sirve el último playlist bueno
var LIVE_WINDOW_SEGMENTS = 12;   // ventana propia (el portal manda solo 6 = ~30 s)
var EXTRAS_TTL_MS = 12000;       // un segmento que el CDN ya no lista se conserva un poco más
var SEGMENT_CACHE_MAX = 10;      // segmentos en memoria por sesión (los más recientes)
var SEGMENT_CACHE_BYTES = 18 * 1024 * 1024; // tope de bytes en memoria por sesión (VPS con 1 GB)
var SEGMENT_CACHE_TTL_MS = 60000; // vida de un segmento en la caché
var PREFETCH_AHEAD = 4;          // segmentos nuevos que se adelantan del CDN
var MAX_SEGMENT_JOBS = 4;        // descargas simultáneas por sesión (adelanto incluido)
var RANGE_FIRST_BYTES = 262144;  // primera petición por rangos (256 KiB): revela el tamaño total
var RANGE_PART_BYTES = 393216;   // trozo de cada conexión (384 KiB)
var RANGE_MAX_PARTS = 6;         // conexiones en paralelo por segmento
var SEGMENT_PART_IDLE_MS = 4000;    // trozo: 4 s sin datos -> se corta y se repite en otra conexión
var SEGMENT_PART_DEADLINE_MS = 7000; // trozo: más de 7 s aunque gotee -> se corta y se repite
var SEGMENT_PART_ATTEMPTS = 4;      // intentos por trozo antes de rendirse
var SEGMENT_SPLIT_BYTES = 262144;   // un trozo mayor que esto que falla se parte en dos
var SEGMENT_JOB_DEADLINE_MS = 40000; // tope total de un segmento
var POLL_INTERVAL_MS = 2500;        // sondeo de fondo de la ventana mientras alguien mira
var POLL_IDLE_MS = 60000;           // sin peticiones del reproductor: el sondeo se apaga
var POLL_FRESH_MS = 6000;           // playlist refrescado hace menos: se entrega al instante
var SESSION_IDLE_CACHE_MS = 90000; // sesión sin peticiones: se suelta la caché (memoria)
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
    var extrasTtlMs = Number(options.extrasTtlMs) > 0 ? Number(options.extrasTtlMs) : EXTRAS_TTL_MS;
    var playlistStaleMs = Number(options.playlistStaleMs) > 0 ? Number(options.playlistStaleMs) : PLAYLIST_STALE_MS;
    var playlistDeadlineMs = Number(options.playlistDeadlineMs) > 0 ? Number(options.playlistDeadlineMs) : PLAYLIST_DEADLINE_MS;
    var pollIntervalMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : POLL_INTERVAL_MS;
    var pollIdleMs = Number(options.pollIdleMs) > 0 ? Number(options.pollIdleMs) : POLL_IDLE_MS;
    var playlistFreshMs = Number(options.playlistFreshMs) > 0 ? Number(options.playlistFreshMs) : POLL_FRESH_MS;
    var sessionIdleCacheMs = Number(options.sessionIdleCacheMs) > 0 ? Number(options.sessionIdleCacheMs) : SESSION_IDLE_CACHE_MS;
    var gcIntervalMs = Number(options.gcIntervalMs) > 0 ? Number(options.gcIntervalMs) : 30000;
    var sessions = Object.create(null);

    // Un canal que nadie mira no debe retener la caché de segmentos hasta que
    // caduque la sesión (4 h): al pasar el rato sin peticiones se suelta.
    function dropSessionCache(session) {
        if (session.segmentOrder.length === 0) return;
        session.segmentCache = Object.create(null);
        session.segmentOrder = [];
    }

    var gcTimer = setInterval(function () {
        var now = Date.now();
        for (var sid in sessions) {
            if (!Object.prototype.hasOwnProperty.call(sessions, sid)) continue;
            var session = sessions[sid];
            if (session.expiresAt <= now) {
                stopPoller(session);
                delete sessions[sid];
                continue;
            }
            if (session.lastSeenAt && now - session.lastSeenAt > sessionIdleCacheMs) {
                dropSessionCache(session);
            }
        }
    }, gcIntervalMs);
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
        session.lastSeenAt = Date.now();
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
            segmentCache: Object.create(null),
            segmentOrder: [],
            segmentJobs: Object.create(null),
            lastPlaylist: null,
            tagsLogged: false,
            rangesLogged: false,
            sid: sid,
            windowAt: 0,
            lastPlayerAt: 0,
            pollTimer: null,
            refreshing: false,
            waiters: [],
            lastSeenAt: Date.now(),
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

    // ---- Caché de segmentos y adelanto ----------------------------------------------

    function cacheDrop(session, url) {
        var key = segmentKey(url);
        if (!session.segmentCache[key]) return;
        delete session.segmentCache[key];
        var pos = session.segmentOrder.indexOf(key);
        if (pos >= 0) session.segmentOrder.splice(pos, 1);
    }

    function cacheGet(session, url) {
        var hit = session.segmentCache[segmentKey(url)];
        if (!hit) return null;
        if (Date.now() - hit.at > SEGMENT_CACHE_TTL_MS) {
            cacheDrop(session, url);
            return null;
        }
        return hit;
    }

    function cachePut(session, url, buffer, contentType) {
        if (!buffer || !buffer.length || buffer.length > SEGMENT_CACHE_BYTES) return;
        var key = segmentKey(url);
        if (session.segmentCache[key]) cacheDrop(session, url);
        session.segmentCache[key] = { buf: buffer, type: contentType || 'video/mp2t', at: Date.now() };
        session.segmentOrder.push(key);
        var bytes = 0;
        for (var i = 0; i < session.segmentOrder.length; i++) {
            bytes += ((session.segmentCache[session.segmentOrder[i]] || {}).buf || { length: 0 }).length;
        }
        while (session.segmentOrder.length > SEGMENT_CACHE_MAX ||
               (bytes > SEGMENT_CACHE_BYTES && session.segmentOrder.length > 1)) {
            var old = session.segmentOrder.shift();
            var drop = session.segmentCache[old];
            if (drop) bytes -= drop.buf.length;
            delete session.segmentCache[old];
        }
    }

    // ---- Descargas de segmento compartidas -------------------------------------------

    // Un solo trabajo por URL: el adelanto y todos los reproductores que pidan
    // ese segmento reciben los mismos bytes según van llegando del CDN. Antes
    // cada petición abría su propia descarga (el CDN contestaba dos veces) o
    // esperaba 5 s a que terminara el adelanto y volvía a empezar.
    function segmentHead(res, job) {
        var out = {
            'Content-Type': job.type,
            'Cache-Control': 'no-store'
        };
        if (job.length > 0) out['Content-Length'] = String(job.length);
        res.writeHead(job.status || 200, out);
    }

    function jobClose(res) {
        try { res.end(); } catch (e) { /* el reproductor ya cerró */ }
    }

    function detachSubscriber(job, res) {
        var pos = job.subscribers.indexOf(res);
        if (pos >= 0) job.subscribers.splice(pos, 1);
    }

    function broadcastHead(job) {
        for (var i = 0; i < job.subscribers.length; i++) {
            try { segmentHead(job.subscribers[i], job); } catch (e) { /* nada */ }
        }
    }

    function broadcastChunk(job, chunk) {
        for (var i = 0; i < job.subscribers.length; i++) {
            try { job.subscribers[i].write(chunk); } catch (e) { /* nada */ }
        }
    }

    function broadcastEnd(job) {
        var list = job.subscribers;
        job.subscribers = [];
        for (var i = 0; i < list.length; i++) jobClose(list[i]);
    }

    function activeJobs(session) {
        var count = 0;
        for (var key in session.segmentJobs) {
            if (Object.prototype.hasOwnProperty.call(session.segmentJobs, key)) count++;
        }
        return count;
    }

    function dropJob(session, url, job) {
        var key = segmentKey(url);
        if (session.segmentJobs[key] === job) delete session.segmentJobs[key];
    }

    function finishJob(session, url, job) {
        if (job.done) return;
        job.done = true;
        job.rangeParts = null;
        dropJob(session, url, job);
        var complete = !job.incomplete && (job.expectTotal <= 0 || job.total >= job.expectTotal);
        if (job.status === 200 && complete && !job.tooBig && job.chunks.length) {
            cachePut(session, url, Buffer.concat(job.chunks), job.type);
        } else if (job.status === 200 && !complete) {
            logger('[live-stream] segmento incompleto: ' + job.total + '/' + job.expectTotal +
                ' bytes; no se guarda en caché');
        }
        broadcastEnd(job);
    }

    function failJob(session, url, job, status, message) {
        if (job.done) return;
        job.done = true;
        job.rangeParts = null;
        dropJob(session, url, job);
        var list = job.subscribers;
        job.subscribers = [];
        for (var i = 0; i < list.length; i++) {
            var res = list[i];
            if (!res.headersSent) {
                res.writeHead(status || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(message || 'el servidor de vivo no respondió');
            } else {
                jobClose(res);
            }
        }
    }

    function pushChunk(job, chunk) {
        if (!chunk || !chunk.length) return;
        if (job.total + chunk.length <= SEGMENT_CACHE_BYTES) {
            job.chunks.push(chunk);
            job.total += chunk.length;
        } else {
            job.tooBig = true;
        }
        broadcastChunk(job, chunk);
    }

    // Emite al reproductor las partes ya listas, siempre en orden.
    function flushRangeParts(job) {
        while (job.rangeParts && job.rangeNext < job.rangeParts.length && job.rangeParts[job.rangeNext].ready) {
            var part = job.rangeParts[job.rangeNext];
            job.rangeNext++;
            pushChunk(job, part.buf);
            part.buf = null;
        }
        return !!(job.rangeParts && job.rangeNext >= job.rangeParts.length);
    }

    function inFlightParts(job) {
        var count = 0;
        if (!job.rangeParts) return 0;
        for (var i = 0; i < job.rangeParts.length; i++) {
            if (!job.rangeParts[i].ready && job.rangeParts[i].req) count++;
        }
        return count;
    }

    // Un trozo del segmento en su propia conexión por rango. Si el CDN no
    // contesta, gotea o devuelve otra cosa, se corta y se repite en otra
    // conexión (ver partFailed): antes se daba el segmento por bueno a medias
    // y el reproductor recibía un TS cortado (corte y pantalla negra).
    function requestRangePart(session, url, job, part, attempt) {
        if (!part || job.done || part.ready) return;
        if (part.req) { try { part.req.destroy(); } catch (e) { /* nada */ } part.req = null; }
        part.token = (part.token || 0) + 1;
        var token = part.token;
        var parsed;
        try {
            parsed = new URL(url);
        } catch (e) {
            partFailed(session, url, job, part, attempt);
            return;
        }
        var transport = parsed.protocol === 'https:' ? https : http;
        var signed = liveSign.signedHeaders({ url: url, license: session.license, cdns: session.cdns }, Date.now()) || {};
        var headers = {};
        for (var hk in signed) {
            if (Object.prototype.hasOwnProperty.call(signed, hk)) headers[hk] = signed[hk];
        }
        headers.Range = 'bytes=' + part.start + '-' + part.end;
        part.lastStatus = 'sin respuesta';
        var expected = part.end - part.start + 1;
        var settled = false;
        var hardTimer = null;
        function settle(ok, buf) {
            if (settled) return;
            settled = true;
            if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
            if (job.done || part.token !== token) return;
            part.req = null;
            if (ok && buf && buf.length === expected) {
                part.buf = buf;
                part.ready = true;
                if (flushRangeParts(job)) {
                    job.rangeParts = null;
                    finishJob(session, url, job);
                } else {
                    pumpRangeParts(session, url, job);
                }
                return;
            }
            partFailed(session, url, job, part, attempt);
        }
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: SEGMENT_PART_IDLE_MS
        }, function (upstream) {
            if (Number(upstream.statusCode) !== 206) {
                part.lastStatus = 'CDN ' + upstream.statusCode;
                upstream.resume();
                settle(false, null);
                return;
            }
            var chunks = [];
            upstream.on('data', function (chunk) { chunks.push(chunk); });
            upstream.on('end', function () {
                var got = Buffer.concat(chunks);
                if (got.length !== expected) part.lastStatus = 'CDN 206 con ' + got.length + ' de ' + expected + ' bytes';
                settle(true, got);
            });
            upstream.on('error', function () { settle(false, null); });
        });
        part.req = request;
        hardTimer = setTimeout(function () {
            if (settled) return;
            request.destroy(new Error('trozo lento'));
        }, SEGMENT_PART_DEADLINE_MS);
        if (hardTimer.unref) hardTimer.unref();
        request.on('timeout', function () { request.destroy(new Error('trozo timeout')); });
        request.on('error', function () { settle(false, null); });
        request.end();
    }

    function pumpRangeParts(session, url, job) {
        if (job.done || !job.rangeParts) return;
        for (var i = 0; i < job.rangeParts.length; i++) {
            if (inFlightParts(job) >= RANGE_MAX_PARTS) break;
            var part = job.rangeParts[i];
            if (part.ready || part.req || part.retryTimer) continue;
            requestRangePart(session, url, job, part, 1);
        }
    }

    function partFailed(session, url, job, part, attempt) {
        if (job.done || !job.rangeParts || part.ready) return;
        var index = job.rangeParts.indexOf(part);
        if (index < 0) return;
        part.req = null;
        if (Date.now() - job.startedAt > SEGMENT_JOB_DEADLINE_MS) {
            job.incomplete = true;
            job.rangeParts = null;
            finishJob(session, url, job);
            return;
        }
        var size = part.end - part.start + 1;
        if (size > SEGMENT_SPLIT_BYTES && attempt >= 2) {
            // Un trozo grande que ya falló se parte en dos mitades: el CDN va
            // bien en trozos pequeños y así no se atora todo el segmento.
            var mid = part.start + Math.floor(size / 2) - 1;
            job.rangeParts.splice(index, 1,
                { start: part.start, end: mid, buf: null, ready: false, req: null, retryTimer: null, token: 0 },
                { start: mid + 1, end: part.end, buf: null, ready: false, req: null, retryTimer: null, token: 0 });
            pumpRangeParts(session, url, job);
            return;
        }
        if (attempt < SEGMENT_PART_ATTEMPTS) {
            var delay = Math.min(400, 80 * attempt);
            part.retryTimer = setTimeout(function () {
                part.retryTimer = null;
                if (!job.done) requestRangePart(session, url, job, part, attempt + 1);
            }, delay);
            if (part.retryTimer.unref) part.retryTimer.unref();
            return;
        }
        logger('[live-stream] trozo de ' + size + ' B sin completar tras ' + attempt +
            ' intentos (' + (part.lastStatus || 'sin respuesta') + '); segmento incompleto');
        job.incomplete = true;
        job.rangeParts = null;
        finishJob(session, url, job);
    }

    // El CDN entrega los segmentos a trompicones por conexión (se han visto
    // 50 s para 2 MB en un GET normal y 1.4 s por rangos en paralelo). Tras la
    // sonda que revela el tamaño total, el resto se pide en trozos de ~384 KiB,
    // hasta RANGE_MAX_PARTS conexiones a la vez, y se emite en orden.
    function startRangeParts(session, url, job, offset, total) {
        var remaining = total - offset;
        if (!(remaining > 0)) { finishJob(session, url, job); return; }
        var count = Math.max(1, Math.ceil(remaining / RANGE_PART_BYTES));
        var size = Math.ceil(remaining / count);
        var parts = [];
        var cursor = offset;
        for (var i = 0; i < count && cursor < total; i++) {
            var start = cursor;
            var end = Math.min(total - 1, start + size - 1);
            cursor = end + 1;
            parts.push({ start: start, end: end, buf: null, ready: false, req: null, retryTimer: null, token: 0 });
        }
        job.rangeParts = parts;
        job.rangeNext = 0;
        if (!session.rangesLogged) {
            session.rangesLogged = true;
            logger('[live-stream] segmento por rangos: ' + parts.length +
                ' trozos en hasta ' + RANGE_MAX_PARTS + ' conexiones (total ' + total + ' bytes)');
        }
        pumpRangeParts(session, url, job);
    }

    function requestJob(session, url, job, headers, targetUrl, depth) {
        if (job.done) return;
        var parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            failJob(session, url, job, 500, 'URL de segmento no válida');
            return;
        }
        var isProbe = depth === 0;
        if (isProbe) job.probeAttempts = (job.probeAttempts || 0) + 1;
        var transport = parsed.protocol === 'https:' ? https : http;
        var requestHeaders = {};
        for (var hk2 in headers) {
            if (Object.prototype.hasOwnProperty.call(headers, hk2)) requestHeaders[hk2] = headers[hk2];
        }
        // La primera petición pide sólo el primer trozo: si el CDN contesta
        // 206 con el total, el resto se baja en paralelo (ver startRangeParts).
        if (isProbe) requestHeaders.Range = 'bytes=0-' + (RANGE_FIRST_BYTES - 1);
        var probeTimer = null;
        var responded = false;
        var moved = false;
        var streamDone = false;
        function clearProbe() {
            if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
        }
        function retryProbe() {
            if (job.done) return;
            if ((job.probeAttempts || 0) >= 3) return;
            var wait = setTimeout(function () {
                clearProbe();
                if (!job.done) requestJob(session, url, job, headers, targetUrl, depth);
            }, 120);
            if (wait.unref) wait.unref();
        }
        var request = transport.request(parsed, {
            method: 'GET',
            headers: requestHeaders,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            clearProbe();
            responded = true;
            var location = upstream.headers.location;
            if (String(upstream.statusCode).charAt(0) === '3' && location && depth < MAX_REDIRECTS) {
                upstream.resume();
                moved = true;
                var absolute = absoluteUrl(location, targetUrl);
                var nextAuthority = absolute ? liveSign.normalizeAuthority(liveSign.authorityOf(absolute)) : '';
                if (nextAuthority && session.allowedHosts[nextAuthority] === true) {
                    requestJob(session, url, job, headers, absolute, depth + 1);
                    return;
                }
                failJob(session, url, job, 502, 'redirección del CDN fuera de la sesión');
                return;
            }
            var status = Number(upstream.statusCode) || 502;
            if (status !== 200 && status !== 206) {
                moved = true;
                upstream.resume();
                var badDone = false;
                var onBad = function () {
                    if (badDone || job.done) return;
                    badDone = true;
                    if (isProbe && job.total === 0 && (job.probeAttempts || 0) < 3) { retryProbe(); return; }
                    failJob(session, url, job, status, 'el CDN respondió ' + status);
                };
                upstream.on('end', onBad);
                upstream.on('error', onBad);
                return;
            }
            var rangeTotal = 0;
            var rangeMatch = /\/(\d+)\s*$/.exec(String(upstream.headers['content-range'] || ''));
            if (status === 206 && rangeMatch) rangeTotal = Number(rangeMatch[1]);
            var partial = status === 206 && rangeTotal > 0;
            job.status = 200;
            job.type = upstream.headers['content-type'] || 'video/mp2t';
            job.length = partial ? rangeTotal : (Number(upstream.headers['content-length']) || 0);
            if (!job.headed) {
                job.headed = true;
                broadcastHead(job);
            }
            if (partial) {
                job.expectTotal = rangeTotal;
                var firstChunks = [];
                var firstDone = false;
                function firstFailed() {
                    if (firstDone || job.done) return;
                    firstDone = true;
                    if (job.total === 0 && (job.probeAttempts || 0) < 3) {
                        clearProbe();
                        requestJob(session, url, job, headers, targetUrl, depth);
                        return;
                    }
                    job.incomplete = true;
                    job.rangeParts = null;
                    finishJob(session, url, job);
                }
                upstream.on('data', function (chunk) { firstChunks.push(chunk); });
                upstream.on('end', function () {
                    if (firstDone || job.done) return;
                    firstDone = true;
                    clearProbe();
                    var firstBuf = Buffer.concat(firstChunks);
                    if (firstBuf.length > rangeTotal) firstBuf = firstBuf.slice(0, rangeTotal);
                    if (!firstBuf.length) {
                        if ((job.probeAttempts || 0) < 3) {
                            requestJob(session, url, job, headers, targetUrl, depth);
                            return;
                        }
                        job.incomplete = true;
                        finishJob(session, url, job);
                        return;
                    }
                    pushChunk(job, firstBuf);
                    if (firstBuf.length >= rangeTotal) {
                        finishJob(session, url, job);
                        return;
                    }
                    startRangeParts(session, url, job, firstBuf.length, rangeTotal);
                });
                upstream.on('error', firstFailed);
                upstream.on('aborted', firstFailed);
                return;
            }
            upstream.on('data', function (chunk) { pushChunk(job, chunk); });
            upstream.on('end', function () {
                if (streamDone || job.done) return;
                streamDone = true;
                finishJob(session, url, job);
            });
            upstream.on('error', function () {
                if (streamDone || job.done) return;
                streamDone = true;
                job.incomplete = true;
                finishJob(session, url, job);
            });
        });
        if (isProbe) {
            // La sonda no puede quedarse colgada: si el CDN gotea, se corta y se repite.
            probeTimer = setTimeout(function () {
                if (responded || job.done || job.total > 0) return;
                try { request.destroy(new Error('sonda lenta')); } catch (e) { /* nada */ }
            }, SEGMENT_PART_DEADLINE_MS);
            if (probeTimer.unref) probeTimer.unref();
        }
        request.on('timeout', function () {
            request.destroy(new Error('segmento timeout'));
        });
        request.on('error', function (error) {
            if (responded || job.done) return;
            clearProbe();
            if (isProbe && job.total === 0) {
                moved = true;
                if ((job.probeAttempts || 0) < 3) { retryProbe(); return; }
                failJob(session, url, job, 502,
                    'el servidor de vivo no respondió: ' + (error && error.message ? error.message : 'error'));
                return;
            }
            if (!job.headed) {
                moved = true;
                failJob(session, url, job, 502,
                    'el servidor de vivo no respondió: ' + (error && error.message ? error.message : 'error'));
            } else {
                moved = true;
                job.incomplete = true;
                finishJob(session, url, job);
            }
        });
        request.end();
    }

    function startSegmentJob(session, url, headers) {
        var key = segmentKey(url);
        var existing = session.segmentJobs[key];
        if (existing) return existing;
        var job = {
            url: url,
            status: 0,
            type: 'video/mp2t',
            length: 0,
            expectTotal: 0,
            chunks: [],
            total: 0,
            tooBig: false,
            incomplete: false,
            subscribers: [],
            headed: false,
            done: false,
            rangeParts: null,
            rangeNext: 0,
            probeAttempts: 0,
            startedAt: Date.now()
        };
        session.segmentJobs[key] = job;
        requestJob(session, url, job, headers, url, 0);
        return job;
    }

    // Engancha un reproductor a la descarga en curso: primero recibe lo que ya
    // bajó el adelanto y después los trozos que sigan llegando del CDN.
    function attachSubscriber(session, url, job, res) {
        var cached = cacheGet(session, url);
        if (cached) {
            res.writeHead(200, {
                'Content-Type': cached.type,
                'Content-Length': String(cached.buf.length),
                'Cache-Control': 'no-store'
            });
            res.end(cached.buf);
            return;
        }
        if (job.done) {
            res.writeHead(job.status || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('el segmento ya no está disponible');
            return;
        }
        job.subscribers.push(res);
        res.on('close', function () { detachSubscriber(job, res); });
        if (job.headed) {
            try { segmentHead(res, job); } catch (e) { /* nada */ }
            for (var i = 0; i < job.chunks.length; i++) {
                try { res.write(job.chunks[i]); } catch (e2) { /* nada */ }
            }
        }
    }

    // Baja un segmento por adelantado (sin cliente) y lo deja en la caché. El
    // reproductor luego lo recibe al instante y el CDN lento deja de vaciar
    // el búfer (cortes y pantallas negras).
    function prefetchSegment(session, url) {
        if (!url || cacheGet(session, url) || session.segmentJobs[segmentKey(url)]) return;
        if (activeJobs(session) >= MAX_SEGMENT_JOBS) return;
        var headers = liveSign.signedHeaders({ url: url, license: session.license, cdns: session.cdns }, Date.now());
        if (!headers) return;
        startSegmentJob(session, url, headers);
    }

    function prefetchWindow(session) {
        var w = session.window;
        for (var i = w.length - 1; i >= 0 && i >= w.length - PREFETCH_AHEAD; i--) {
            prefetchSegment(session, w[i].url);
        }
    }

﻿    // ---- GET /playlist.m3u8 ---------------------------------------------------------

    function playlistUpstreamUrl(cdn, playCode) {
        var scheme = cdn && cdn.scheme === 'https' ? 'https' : 'http';
        return scheme + '://' + cdn.host + '/live/' + encodeURIComponent(playCode) + '.m3u8';
    }

    function sendPlaylist(res, body) {
        res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body, 'utf8')),
            'Cache-Control': 'no-store'
        });
        res.end(body);
    }

    // Pide el manifiesto a un CDN concreto. {cdn, status, text}; text vacío si
    // el CDN contestó algo que no es HLS.
    function fetchPlaylistFrom(cdn, targetUrl, license, timeoutMs, cb) {
        var headers = liveSign.signedHeaders({ url: targetUrl, license: license, cdns: [cdn] }, Date.now());
        var parsed = null;
        if (headers) { try { parsed = new URL(targetUrl); } catch (e) { parsed = null; } }
        if (!headers || !parsed) { cb({ cdn: cdn, status: 0, text: '' }); return; }
        var transport = parsed.protocol === 'https:' ? https : http;
        var done = false;
        function finish(result) { if (done) return; done = true; cb(result); }
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: timeoutMs
        }, function (upstream) {
            var status = Number(upstream.statusCode) || 0;
            if (String(upstream.statusCode).charAt(0) !== '2') {
                upstream.resume();
                upstream.on('end', function () { finish({ cdn: cdn, status: status, text: '' }); });
                upstream.on('error', function () { finish({ cdn: cdn, status: status, text: '' }); });
                return;
            }
            var chunks = [];
            var total = 0;
            upstream.on('data', function (chunk) {
                total += chunk.length;
                if (chunks.length < 64 && total <= 2 * 1024 * 1024) chunks.push(chunk);
            });
            upstream.on('end', function () {
                var text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
                finish({ cdn: cdn, status: status, text: /^\s*#EXTM3U/.test(text) ? text : '' });
            });
            upstream.on('error', function () { finish({ cdn: cdn, status: 0, text: '' }); });
        });
        request.on('timeout', function () { request.destroy(new Error('playlist timeout')); });
        request.on('error', function () { finish({ cdn: cdn, status: 0, text: '' }); });
        request.end();
    }

    // Refresca la ventana propia. Con un CDN preferido ya conocido se le
    // pregunta primero a él; si falla (409/404/sin respuesta) los demás se
    // preguntan a la vez y gana el primero que devuelva HLS. Antes se probaban
    // en fila y cada 409/404 sumaba segundos hasta dejar al reproductor sin
    // playlist. Si al final no hay señal, se sirve el último playlist bueno
    // (playlistStaleMs) para que el reproductor siga tirando de la caché.
    function refreshPlaylist(sid, session, done) {
        session.waiters.push(done);
        if (session.refreshing) return;
        session.refreshing = true;
        var settled = false;
        var startedAt = Date.now();
        var lastStatus = 0;
        var deadline = null;

        function deliver(err, body) {
            if (settled) return;
            settled = true;
            session.refreshing = false;
            if (deadline) { clearTimeout(deadline); deadline = null; }
            var list = session.waiters;
            session.waiters = [];
            for (var i = 0; i < list.length; i++) {
                try { list[i](err, body); } catch (e) { /* nada */ }
            }
        }

        function giveUp() {
            if (settled) return;
            var stale = session.lastPlaylist;
            if (stale && Date.now() - stale.at <= playlistStaleMs) {
                deliver(null, stale.body);
                return;
            }
            session.preferredCdn = -1;
            deliver(lastStatus || 502, null);
        }

        function succeed(win) {
            if (settled) return;
            var slot = session.cdns.indexOf(win.cdn);
            if (slot >= 0) session.preferredCdn = slot;
            var body = buildLivePlaylist(sid, session, win.url, win.text, slot);
            session.lastPlaylist = { body: body, at: Date.now() };
            session.windowAt = Date.now();
            prefetchWindow(session);
            deliver(null, body);
        }

        var order = [];
        for (var oi = 0; oi < session.cdns.length; oi++) order.push(oi);
        if (session.preferredCdn > 0 && session.preferredCdn < order.length) {
            order.unshift(order.splice(session.preferredCdn, 1)[0]);
        }

        function ask(slots, onAllFailed) {
            var pending = slots.length;
            if (!pending) { onAllFailed(); return; }
            for (var si = 0; si < slots.length; si++) {
                (function (slot) {
                    var cdn = session.cdns[slot];
                    var targetUrl = playlistUpstreamUrl(cdn, session.playCode);
                    fetchPlaylistFrom(cdn, targetUrl, session.license, PLAYLIST_TIMEOUT_MS, function (result) {
                        if (settled) return;
                        if (result.status === 200 && result.text) {
                            succeed({ cdn: cdn, url: targetUrl, text: result.text });
                            return;
                        }
                        if (result.status) lastStatus = result.status;
                        if (--pending > 0) return;
                        onAllFailed();
                    });
                })(slots[si]);
            }
        }

        function round(attempt) {
            var retryOrGiveUp = function () {
                if (settled) return;
                if (attempt < 1 && Date.now() - startedAt < playlistDeadlineMs - 1500) {
                    var wait = setTimeout(function () { if (!settled) round(attempt + 1); }, 180);
                    if (wait.unref) wait.unref();
                    return;
                }
                logger('[live-stream] playlist sin señal en los CDN (último estado ' +
                    (lastStatus || 'sin respuesta') + ')');
                giveUp();
            };
            if (attempt === 0 && session.preferredCdn >= 0 && order.length > 1) {
                ask([order[0]], function () {
                    if (!settled) ask(order.slice(1), retryOrGiveUp);
                });
            } else {
                ask(order.slice(), retryOrGiveUp);
            }
        }

        deadline = setTimeout(giveUp, playlistDeadlineMs);
        if (deadline.unref) deadline.unref();
        round(0);
    }

    function stopPoller(session) {
        if (session.pollTimer) {
            clearInterval(session.pollTimer);
            session.pollTimer = null;
        }
    }

    // Mientras alguien mira el canal se refresca la ventana y se adelantan los
    // segmentos en segundo plano, aunque el reproductor no pida el playlist en
    // ese instante. Si nadie pide nada en pollIdleMs, se apaga solo.
    function ensurePoller(session) {
        if (session.pollTimer || !session.sid) return;
        session.pollTimer = setInterval(function () {
            if (!session.lastPlayerAt || Date.now() - session.lastPlayerAt > pollIdleMs) {
                stopPoller(session);
                return;
            }
            if (session.refreshing) return;
            if (Date.now() - session.windowAt < pollIntervalMs - 400) return;
            refreshPlaylist(session.sid, session, function () {});
        }, Math.max(400, Math.floor(pollIntervalMs / 2)));
        if (session.pollTimer.unref) session.pollTimer.unref();
    }

    function servePlaylist(sid, res) {
        var session = getSession(sid);
        if (!session) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('sesión de reproducción finalizada; vuelve a abrir el canal');
            return;
        }
        session.lastPlayerAt = Date.now();
        ensurePoller(session);
        var fresh = session.lastPlaylist && Date.now() - session.lastPlaylist.at <= playlistFreshMs;
        if (fresh) {
            sendPlaylist(res, session.lastPlaylist.body);
            if (!session.refreshing && Date.now() - session.windowAt >= pollIntervalMs) {
                refreshPlaylist(sid, session, function () {});
            }
            return;
        }
        refreshPlaylist(sid, session, function (err, body) {
            if (res.headersSent) return;
            if (body) { sendPlaylist(res, body); return; }
            var status = typeof err === 'number' && err >= 400 && err < 500 ? err : 502;
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(status >= 400 && status < 500
                ? 'la señal respondió ' + status + ' en los servidores del canal'
                : 'el servidor de vivo no respondió');
        });
    }


    function segmentKey(url) {
        var raw = String(url || '').split('#')[0];
        var q = raw.indexOf('?');
        var path = q >= 0 ? raw.slice(0, q) : raw;
        return path.slice(path.lastIndexOf('/') + 1) || path;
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

    // Extrae segmentos y conserva las etiquetas que el CDN ponga entre ellos
    // (#EXT-X-KEY, #EXT-X-MAP, #EXT-X-DISCONTINUITY, #EXT-X-PROGRAM-DATE-TIME,
    // #EXT-X-GAP y el #EXT-X-BYTERANGE del segmento). Sin ellas la ventana
    // propia rompería las señales cifradas o con discontinuidad.
    // Reescribe el URI="..." de una etiqueta (#EXT-X-KEY, #EXT-X-MAP...) a la
    // ruta firmada del proxy, igual que se hace con los segmentos.
    function proxifyTagLine(session, sid, line) {
        return String(line).replace(/URI="([^"]+)"/, function (whole, uri) {
            var absolute = String(uri).replace(/&amp;/g, '&');
            if (!/^[A-Za-z][A-Za-z0-9+.\-]*:\/\//.test(absolute)) return whole;
            approveHost(session, absolute);
            return 'URI="/xuper/live/' + sid + '/s/' + base64UrlEncode(absolute) + '"';
        });
    }

    function parseUpstreamSegments(playlistUrl, playlist) {
        var lines = String(playlist || '').split('\n');
        var out = [];
        var duration = null;
        var prefix = [];
        var byteRange = '';
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].replace(/\r$/, '').trim();
            if (line === '') continue;
            var ext = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
            if (ext) { duration = parseFloat(ext[1]); continue; }
            if (line.charAt(0) === '#') {
                if (/^#EXT-X-BYTERANGE:/i.test(line)) byteRange = line;
                else if (/^#EXT-X-(?:KEY|MAP|DISCONTINUITY|PROGRAM-DATE-TIME|GAP)/i.test(line)) prefix.push(line);
                continue;
            }
            var absolute = absoluteUrl(line, playlistUrl);
            if (!absolute) { duration = null; prefix = []; byteRange = ''; continue; }
            out.push({
                url: absolute,
                key: segmentKey(absolute),
                duration: duration !== null && isFinite(duration) && duration > 0 ? duration : 0,
                prefix: prefix,
                byteRange: byteRange
            });
            duration = null;
            prefix = [];
            byteRange = '';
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
        var parsed = parseUpstreamSegments(playlistUrl, playlist);
        if (!parsed.length) return rewritePlaylist(sid, session, playlistUrl, playlist);
        if (!session.tagsLogged) {
            var tagNames = [];
            for (var tq = 0; tq < parsed.length; tq++) {
                var tpre = parsed[tq].prefix || [];
                for (var tp = 0; tp < tpre.length; tp++) {
                    var tname = tpre[tp].split(':')[0];
                    if (tagNames.indexOf(tname) < 0) tagNames.push(tname);
                }
                if (parsed[tq].byteRange && tagNames.indexOf('#EXT-X-BYTERANGE') < 0) tagNames.push('#EXT-X-BYTERANGE');
            }
            if (tagNames.length) {
                session.tagsLogged = true;
                logger('[live-stream] manifiesto con etiquetas: ' + tagNames.join(','));
            }
        }
        if (session.nextSeq === null) {
            var firstSeq = parseMediaSequence(playlist);
            session.nextSeq = firstSeq === null ? 0 : firstSeq;
        }
        var window = session.window;
        var now = Date.now();
        var listed = Object.create(null);
        var lastPrefix = window.length ? (window[window.length - 1].prefix || []) : [];
        for (var i = 0; i < parsed.length; i++) {
            var seg = parsed[i];
            listed[seg.key] = true;
            var seen = false;
            for (var w = 0; w < window.length; w++) {
                if (window[w].key === seg.key) {
                    seen = true;
                    window[w].listedAt = now;
                    // El CDN re-firma la URL en cada refresco: se guarda la más
                    // reciente para pedir el segmento si hace falta.
                    if (seg.url) window[w].url = seg.url;
                    break;
                }
            }
            if (seen) continue;
            // Las etiquetas «pegajosas» (#EXT-X-KEY, #EXT-X-MAP...) se heredan
            // al segmento siguiente: así la clave no desaparece de la ventana
            // cuando sale el segmento que la traía.
            var prefix = seg.prefix && seg.prefix.length ? seg.prefix : lastPrefix;
            lastPrefix = prefix;
            window.push({
                key: seg.key,
                url: seg.url,
                duration: seg.duration || (window.length ? window[window.length - 1].duration : 5),
                seq: session.nextSeq++,
                listedAt: now,
                prefix: prefix,
                byteRange: seg.byteRange || ''
            });
        }
        // Los segmentos que el CDN ya no lista se conservan sólo un refresco
        // más (puente entre CDNs); si no, el reproductor pide un segmento
        // caducado y el CDN contesta 404 (cortes).
        for (var r = window.length - 1; r >= 0; r--) {
            if (!listed[window[r].key] && now - (window[r].listedAt || 0) > extrasTtlMs) window.splice(r, 1);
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
        var lastEmittedPrefix = null;
        for (var j = 0; j < window.length; j++) {
            approveHost(session, window[j].url);
            var pre = window[j].prefix || [];
            var preKey = pre.join('\n');
            if (preKey !== lastEmittedPrefix) {
                for (var p = 0; p < pre.length; p++) out.push(proxifyTagLine(session, sid, pre[p]));
                lastEmittedPrefix = preKey;
            }
            out.push('#EXTINF:' + window[j].duration.toFixed(3) + ', no desc');
            if (window[j].byteRange) out.push(window[j].byteRange);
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
        session.lastPlayerAt = Date.now();
        var cached = cacheGet(session, targetUrl);
        if (cached) {
            res.writeHead(200, {
                'Content-Type': cached.type,
                'Content-Length': String(cached.buf.length),
                'Cache-Control': 'no-store'
            });
            res.end(cached.buf);
            return;
        }
        var job = session.segmentJobs[segmentKey(targetUrl)];
        if (job && job.done) job = null;
        if (!job) {
            var headers = signForUrl(sid, targetUrl, Date.now());
            if (!headers) {
                res.writeHead(500);
                res.end('sin firma posible para el segmento');
                return;
            }
            job = startSegmentJob(session, targetUrl, headers);
        }
        attachSubscriber(session, targetUrl, job, res);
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
