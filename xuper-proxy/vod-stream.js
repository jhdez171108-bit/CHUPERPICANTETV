/**
 * Sesiones de reproducción VOD (Xuper Web): passthrough de copias firmadas.
 *
 * Las copias VOD del portal NO se re-firman por petición (al contrario que
 * el vivo): el CDN acepta el Content-Auth EXACTO que `v14/getSlbInfo` entrega
 * en `cdn_list[].url_list[]` (tag «vod», url «free») junto con el
 * Content-License de la propia pista. Como un `<video>` web no puede añadir
 * cabeceras, el backend mismo-origen medieval el tramo:
 *
 *   POST /xuper/vod/openstream                       → { url, seconds, kind }
 *   GET  /xuper/vod/{sid}/s/{url en base64url}       → bytes con cabeceras
 *   GET  /xuper/vod/{sid}/index.m3u8                 → playlist HLS clásica: segmentos .ts individuales
 *   GET  /xuper/vod/{sid}/range.m3u8                 → playlist HLS por rangos (hls.js)
 *   GET  /xuper/vod/{sid}/seg/{n}.ts                 → segmento TS recortado del CDN con Range fijo
 *
 * La app calcula las copias (contrato del cliente de referencia: pistas
 * ordenadas h264/mp4; cada CDN su auth; main_addr/spared_addr), las entrega
 * aquí (SÓLO memoria, TTL del propio auth) y reproduce la primera URL local.
 */
'use strict';

var http = require('http');
var https = require('https');
var crypto = require('crypto');
var liveSign = require('./live-sign');
var vodDiskCacheModule = require('./vod-disk-cache');

var COPIES_LIMIT = 8;             // copias máximo por sesión
var OPEN_BODY_LIMIT = 16 * 1024;  // 16 KiB
var UPSTREAM_TIMEOUT_MS = 20000;
var MAX_REDIRECTS = 2;
// Sondeo de la variante mp4 ante copias ts/h265 (portal masnew): el total
// está acotado para no andar a ciegas por el CDN; cada sondeo pide 8 bytes
// (los cuatro del tamaño de caja y el mago `ftyp`).
var VARIANT_PROBE_LIMIT = 4;
var VARIANT_PROBE_RANGE = 'bytes=0-7';
var VARIANT_PROBE_TIMEOUT_MS = 5000;

// Playlist HLS para copias ts (hls.js demuxa MPEG-TS y el navegador decodifica
// HEVC con hardware): la sesión entrega `index.m3u8` con la MISMA copia ts
// troceada en rangos virtuales `#EXT-X-BYTERANGE` — el passthrough Range/206
// existente sirve cada trozo tal cual, así que hls.js descarga progresivo,
// demuxa y llena el MSE sin buffer entero en RAM. El tamaño real del archivo
// se mide UNA vez con un `Range: bytes=0-1` (Content-Range del 206) y la
// playlist se cachea en la sesión.
var HLS_CHUNK_MIN_BYTES = 4 * 1024 * 1024;
// Paquete MPEG-TS: los trozos se alinean a este múltiplo para que cada
// segmento empiece en un byte de sincronía 0x47.
var TS_PACKET_BYTES = 188;
var HLS_CHUNK_TARGET = 4000;          // techo de trozos: sube el trozo, no la playlist
// Duración de un título sin dato del portal: estimación por bitrate de una
// señal H.265 IPTV media. Sólo afecta al mapeo del seek (EXTINF), no a los
// bytes servidos.
var TS_ESTIMATED_BITRATE_BPS = 1000000;
// Duración real cuando el portal no la da: se leen los PTS del propio
// MPEG-TS (primer MiB y último MiB; reloj de 90 kHz, vuelta a 2^33 ticks).
var TS_PTS_HZ = 90000;
var TS_PTS_WRAP = 8589934592;
var TS_DURATION_PROBE_BYTES = 1024 * 1024;
// Adelanto y caché de segmentos del VOD: cada trozo pesa ~4 MiB y el CDN de
// Xuper puede tardar decenas de segundos en entregarlo. El proxy baja los
// trozos siguientes mientras el reproductor ve el actual, los guarda en
// memoria y reparte una sola descarga por trozo entre todos los que la pidan.
var VOD_PREFETCH_AHEAD = 2;        // trozos que se adelantan
var VOD_MAX_JOBS = 3;              // descargas simultáneas por sesión
var VOD_CACHE_MAX = 4;             // trozos en memoria por sesión
var VOD_CACHE_BYTES = 24 * 1024 * 1024;
var VOD_RANGE_PART_BYTES = 1024 * 1024; // trozo de cada conexión al CDN (Range paralelo)
var VOD_RANGE_MAX_PARTS = 4;       // conexiones en paralelo por trozo
var VOD_IDLE_CACHE_MS = 120000;    // sesión sin peticiones: se suelta la caché
var VOD_HEDGE_MS = 1200;           // sin cabeceras del CDN: el mismo tramo se pide también a otro espejo

// Literales de cabecera CDN para VOD (el User-Agent del media, no el okhttp
// del portal, como demuestra el cliente de referencia; el App/App-Version
// del dispositivo van con los mismos literales que el resto del port).
var VOD_HEADERS = {
    'User-Agent': 'Ranger/4.9.4-17294ac0',
    'App': 'com.android.msandroid',
    'App-Version': '49902'
};

function clampNumber(value, min, max, fallback) {
    var n = Math.trunc(Number(value));
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function base64UrlEncode(value) {
    return Buffer.from(value, 'utf8').toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value) {
    var b64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    return Buffer.from(b64, 'base64').toString('utf8');
}

// Even absolute http(s) URL with its host -> route lives here.
function absoluteHttpUrl(value) {
    var text = String(value || '');
    var m = /^https?:\/\//i.exec(text);
    if (!m) return '';
    var authority = liveSign.authorityOf(text);
    if (!authority) return '';
    return text;
}

function createVodStreamManager(options) {
    options = options || {};
    var logger = options.logger || function () {};
    var sessions = Object.create(null);
    var vodIdleCacheMs = Number(options.vodIdleCacheMs) > 0 ? Number(options.vodIdleCacheMs) : VOD_IDLE_CACHE_MS;
    var vodGcIntervalMs = Number(options.gcIntervalMs) > 0 ? Number(options.gcIntervalMs) : 30000;
    // Caché en disco compartida entre clientes (opcional: sin `vodDiskDir`
    // sólo hay caché en memoria por sesión).
    var vodDisk = options.vodDiskDir
        ? vodDiskCacheModule.createVodDiskCache({ dir: options.vodDiskDir, maxBytes: options.vodDiskMaxBytes, logger: logger })
        : null;
    var gcTimer = setInterval(function () {
        var now = Date.now();
        for (var sid in sessions) {
            if (!Object.prototype.hasOwnProperty.call(sessions, sid)) continue;
            var session = sessions[sid];
            if (session.expiresAt <= now) {
                delete sessions[sid];
                continue;
            }
            // Un título que nadie mira no debe retener la caché de 4 MiB por trozo.
            if (session.lastSeenAt && now - session.lastSeenAt > vodIdleCacheMs &&
                session.segmentOrder && session.segmentOrder.length) {
                session.segmentCache = Object.create(null);
                session.segmentOrder = [];
            }
        }
    }, vodGcIntervalMs);
    if (gcTimer.unref) gcTimer.unref();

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

    // Clave de contenido para la caché en disco: el contentId del media
    // (público en el catálogo), nunca la URL firmada por sesión. Sin
    // contentId se usa el path del CDN (estable entre sesiones) hasheado.
    function diskTagFor(copy) {
        var text = String((copy && copy.url) || '');
        var m = /\/vod\/([A-Za-z0-9]+)_media/i.exec(text);
        if (m) return m[1];
        var pathname = '';
        try { pathname = new URL(text).pathname; } catch (e) { pathname = text; }
        return 'p' + crypto.createHash('sha1').update(pathname).digest('hex').slice(0, 16);
    }

    // El troceado es función pura del tamaño del archivo, así que el nombre
    // incluye tamaño y troceado: un cambio de plan no mezcla trozos viejos.
    function vodDiskName(session, plan, index) {
        return session.diskTag + '_' + plan.size + '_' + plan.chunkBytes + '_' + index + '.seg';
    }

    /** Devuelve true si la ruta es de este módulo (y responde). */
    function handle(req, res) {
        var url = String(req.url || '').split('?')[0];
        if (url === '/xuper/vod/openstream' && req.method === 'POST') {
            readOpenBody(req, res);
            return true;
        }
        var route = /^\/xuper\/vod\/([0-9a-f]{24})\/s\/([A-Za-z0-9\-_]+)$/.exec(url);
        if (route && req.method === 'GET') {
            serveCopy(route[1], route[2], req, res);
            return true;
        }
        var segment = /^\/xuper\/vod\/([0-9a-f]{24})\/seg\/(\d+)\.ts$/.exec(url);
        if (segment && (req.method === 'GET' || req.method === 'HEAD')) {
            serveSegment(segment[1], Number(segment[2]), req, res);
            return true;
        }
        var playlist = /^\/xuper\/vod\/([0-9a-f]{24})\/(index|range)\.m3u8$/.exec(url);
        if (playlist && (req.method === 'GET' || req.method === 'HEAD')) {
            servePlaylist(playlist[1], req, res, playlist[2]);
            return true;
        }
        return false;
    }

    // ---- POST /xuper/vod/openstream -------------------------------------------------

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
                res.end('cuerpo de copias demasiado grande');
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

    function respondError(res, status, message) {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(message);
    }

    function openStream(raw, res) {
        var body;
        try {
            body = JSON.parse(raw || '{}');
        } catch (e) {
            respondError(res, 400, 'cuerpo no es JSON');
            return;
        }
        var list = Array.isArray(body.copies) ? body.copies : [];
        var valid = [];
        for (var i = 0; i < list.length && valid.length < COPIES_LIMIT; i++) {
            var entry = list[i] || {};
            var url = absoluteHttpUrl(entry.url);
            var auth = String(entry.auth || '').trim();
            var license = String(entry.license || '').trim();
            if (!url || !auth || !license) continue;
            var authority = liveSign.normalizeAuthority(liveSign.authorityOf(url));
            if (!authority) continue;
            var copy = { url: url, auth: auth, license: license, ext: String(entry.ext || '') === 'ts' ? 'ts' : 'mp4' };
            var dup = false;
            for (var j = 0; j < valid.length; j++) {
                if (valid[j].url === url) { dup = true; break; }
            }
            if (dup) continue;
            valid.push(copy);
        }
        if (valid.length === 0) {
            respondError(res, 422, 'ninguna copia de vídeo con auth/licencia válidas');
            return;
        }
        // El portal masnew declara TODAS las pistas como ts/h265: un
        // <video> web no decodifica un TS crudo, pero el borde del CDN
        // suele tener la MISMA pieza bajo `_media.mp4` (el path es un
        // convenio, no la descripción del archivo: verificado E2E — el
        // mp4 del borde entrega la misma corriente TS). Antes de dar el
        // veredicto de ts-solo, se SONDEA la variante con los 8 primeros
        // bytes y las cabeceras de la copia; la variante cuenta SOLO con
        // el mago real `ftyp`. En Tizen (AVPlay decodifica TS/H.265) el
        // front marca `acceptTs` y la copia ts sale como primaria sin sondeo.
        var allTs = true;
        for (var k = 0; k < valid.length; k++) {
            if (valid[k].ext !== 'ts') { allTs = false; break; }
        }
        if (!allTs || body.acceptTs === true || body.hls === true) {
            registerSession(body, valid, null, res);
            return;
        }
        discoverTsVariant(valid, 0, null, function (variant) {
            registerSession(body, valid, variant, res);
        });
    }

    // Sondeo de la variante mp4 de cada copia ts, en orden, máx 4. done se
    // llama con (variant) al hallar una, o (null) si no hay ninguna.
    function discoverTsVariant(valid, index, found, done) {
        if (found || index >= valid.length || index >= VARIANT_PROBE_LIMIT) {
            done(found || null);
            return;
        }
        probePayload(valid[index].url.replace(/\.ts$/i, '.mp4'), valid[index], function (status, contentType, payload) {
            // El borde entrega la MISMA corriente bajo `_media.mp4`
            // (verificado: primera respuesta de bytes 0x47, sync de TS, con
            // content-type mentiroso). La variante cuenta SOLO si el mago
            // real de MP4 (`ftyp` en bytes 4..7) está en el payload.
            if (isRealMp4(status, contentType, payload)) {
                var variant = {
                    url: valid[index].url.replace(/\.ts$/i, '.mp4'),
                    auth: valid[index].auth,
                    license: valid[index].license,
                    ext: 'mp4',
                    variantOf: 'ts'
                };
                done(variant);
                return;
            }
            discoverTsVariant(valid, index + 1, null, done);
        });
    }

    // GET con `Range: bytes=0-7` a la variante con las cabeceras de su copia:
    // Content-Auth/License + UA/App del CDN. 8 bytes: los cuatro del
    // contenedor y el mago `ftyp`, sin descargar el media entero.
    function probePayload(url, copy, done) {
        var once = false;
        var finish = function (status, contentType, payload) {
            if (once) return;
            once = true;
            done(status, contentType, payload);
        };
        var parsed;
        try {
            parsed = new URL(url);
        } catch (e) {
            finish(0, '', null);
            return;
        }
        var transport = parsed.protocol === 'https:' ? https : http;
        var headers = {
            'Content-Auth': copy.auth,
            'Content-License': copy.license,
            Range: VARIANT_PROBE_RANGE
        };
        for (var key in VOD_HEADERS) {
            if (Object.prototype.hasOwnProperty.call(VOD_HEADERS, key)) headers[key] = VOD_HEADERS[key];
        }
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: VARIANT_PROBE_TIMEOUT_MS
        }, function (upstream) {
            var status = Number(upstream.statusCode) || 0;
            var contentType = String(upstream.headers['content-type'] || '');
            var payload = null;
            upstream.on('data', function (chunk) {
                if (payload) return;
                payload = chunk.slice(0, 8);
                upstream.removeAllListeners('data');
                try { request.destroy(); } catch (_e) { /* socket ya cerrado */ }
                finish(status, contentType, payload);
            });
            upstream.on('end', function () {
                finish(status, contentType, payload);
            });
            upstream.on('error', function () {
                finish(0, '', null);
            });
        });
        request.on('timeout', function () {
            request.destroy(new Error('variante: tiempo agotado'));
        });
        request.on('error', function () {
            finish(0, '', null);
        });
        request.end();
    }

    // El mago real de MP4: bytes 4..7 = `ftyp` (los 0..3 son el tamaño de
    // caja, ignorados: CacheFly manda su content-type «video/mp4» aunque el
    // payload sea TS, así que el content-type no basta).
    function isRealMp4(status, contentType, payload) {
        if (status !== 200 && status !== 206) return false;
        if (!payload || payload.length < 8) return false;
        return payload.toString('latin1', 4, 8) === 'ftyp';
    }

    // Registra la sesión y responde la ruta de LA PRIMERA copia (una
    // variante hallada va delante de las ts; copias mp4 nativas van primero).
    // Con `acceptTs` (Tizen/AVPlay, que SÍ decodifica TS/H.265) la copia ts
    // sale como primaria sin veredicto; en el resto de plataformas el
    // ts-solo queda en 422 honesto.
    function registerSession(body, valid, variant, res) {
        var acceptTs = body.acceptTs === true;
        var copies = [];
        var allowedHosts = Object.create(null);
        var candidates = variant ? [variant].concat(valid) : valid;
        for (var i = 0; i < candidates.length && copies.length < COPIES_LIMIT; i++) {
            var copy = candidates[i];
            var authority = liveSign.normalizeAuthority(liveSign.authorityOf(copy.url));
            if (!authority) continue;
            allowedHosts[authority] = true;
            copies.push(copy);
        }
        if (copies.length === 0) {
            respondError(res, 422, 'ninguna copia de vídeo con auth/licencia válidas');
            return;
        }
        var wantsHls = body.hls === true;
        if (copies[0].ext === 'ts' && !acceptTs && !wantsHls) {
            // Variante probada y sin mp4 real en ninguna copia: el veredicto
            // honesto (el <video> web no puede decodificar TS/H.265). Un front
            // con `hls`/`acceptTs` declara capacidad de TS y no llega aquí.
            respondError(res, 422,
                'El portal solo ofrece este título en TS/H.265, que el reproductor web no decodifica.');
            return;
        }
        var sid = crypto.randomBytes(12).toString('hex');
        var ttl = clampNumber(body.ttlSeconds, 30, 14400, 600);
        sessions[sid] = {
            copies: copies,
            allowedHosts: allowedHosts,
            expiresAt: Date.now() + ttl * 1000,
            // Duración real del título si el front la conoce (mapeo del seek
            // en la playlist); 0 ⇒ estimación por bitrate al generarla.
            durationSeconds: Number(body.durationSeconds) > 0 ? clampNumber(body.durationSeconds, 1, 43200, 0) : 0,
            // Plan de troceado (tamaño total y trozo alineado a paquetes TS) y
            // playlists ya generadas por modo: `index.m3u8` clásica (segmentos
            // .ts individuales) y `range.m3u8` por rangos para hls.js.
            plan: null,
            planPending: false,
            planWaiters: [],
            playlists: Object.create(null),
            segmentCache: Object.create(null),
            segmentOrder: [],
            segmentJobs: Object.create(null),
            badCopies: Object.create(null),
            lastSeenAt: Date.now(),
            diskTag: diskTagFor(copies[0])
        };
        var streamPath = '/xuper/vod/' + sid + '/s/' + base64UrlEncode(copies[0].url);
        var kind = 'direct';
        if (wantsHls && copies[0].ext === 'ts') {
            // El front declara demux HLS de TS + decode HEVC (hls.js): el TS
            // sale como playlist por rangos, no como flujo crudo.
            streamPath = '/xuper/vod/' + sid + '/index.m3u8';
            kind = 'hls';
        }
        logger('[vod-stream] apertura copias=' + copies.length +
            (copies[0].variantOf === 'ts' ? ' variante=mp4' :
                (copies[0].ext === 'ts' && acceptTs ? ' ts-aceptada' : '')) +
            (kind === 'hls' ? ' hls' : '') + ' ttl=' + ttl + 's');
        // Identificación de la copia efectivamente servida para el menú de
        // pistas del player: SOLO el contentId del fragmento del media (ese id
        // ya es público en el bean del catálogo). La query de auth/firma del
        // CDN no se expone nunca.
        var servedMedia = /\/vod\/([A-Za-z0-9]+)_media/i.exec(String(copies[0].url || ''));
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({
            ok: true,
            url: streamPath,
            kind: kind,
            seconds: ttl,
            source: servedMedia ? servedMedia[1] : ''
        }));
        if (kind === 'hls') {
            // El plan (tamaño y troceado) se mide ya y los primeros trozos
            // empiezan a bajar antes de que el reproductor pida la playlist.
            ensurePlan(sid, function (planError, plan) {
                var current = getSession(sid);
                if (!planError && plan && current) prefetchVodWindow(current, plan, -1);
            });
        }
    }

    // ---- GET /s/{b64} ---------------------------------------------------------------

    function serveCopy(sid, encodedUrl, req, res) {
        var session = getSession(sid);
        if (!session) {
            respondError(res, 404, 'sesión de reproducción finalizada; vuelve a abrir el título');
            return;
        }
        var url = base64UrlDecode(encodedUrl);
        var copy = null;
        for (var i = 0; i < session.copies.length; i++) {
            if (session.copies[i].url === url) { copy = session.copies[i]; break; }
        }
        if (!copy) {
            respondError(res, 403, 'copia fuera de la sesión de reproducción');
            return;
        }
        fetchUpstream(sid, req, res, copy.url, 0);
    }

    // ---- GET /index.m3u8 ------------------------------------------------------------

    function servePlaylist(sid, req, res, mode) {
        var session = getSession(sid);
        if (!session) {
            respondError(res, 404, 'sesión de reproducción finalizada; vuelve a abrir el título');
            return;
        }
        var primary = session.copies[0];
        if (!primary || primary.ext !== 'ts') {
            respondError(res, 422, 'la sesión no es de copias TS; reproduce la ruta directa');
            return;
        }
        var kind = mode === 'range' ? 'range' : 'segments';
        if (session.playlists[kind]) {
            respondPlaylist(res, session.playlists[kind], req);
            return;
        }
        ensurePlan(sid, function (error, plan) {
            var current = getSession(sid);
            if (!current) {
                respondError(res, 404, 'sesión finalizada durante la preparación de la playlist');
                return;
            }
            if (error || !plan || !(plan.size > 0)) {
                respondError(res, 502, 'no se pudo medir la copia en el CDN: ' +
                    (error && error.message ? error.message : 'sin tamaño declarado'));
                return;
            }
            var text = kind === 'range'
                ? buildRangePlaylist(sid, current, plan)
                : buildSegmentPlaylist(sid, plan);
            current.playlists[kind] = text;
            logger('[vod-stream] playlist hls modo=' + kind + ' bytes=' + plan.size +
                ' dur=' + plan.duration + 's trozos=' + plan.count);
            respondPlaylist(res, text, req);
            // El reproductor pedirá el trozo 0 en cuanto reciba la playlist:
            // el adelanto arranca ya, sin esperar esa petición.
            if (kind === 'segments' && (!req || req.method !== 'HEAD')) {
                prefetchVodWindow(current, plan, -1);
            }
        });
    }

    // Los títulos pueden estar en varios CDN espejo de Xuper (cada uno con su
    // Content-Auth). Se sondean todos a la vez con el mismo `Range: bytes=0-1`
    // y la primera copia que declara tamaño queda como primaria: la más rápida
    // y viva. Las demás quedan de respaldo para `requestVodPart`.
    function chooseCopy(sid, session, done) {
        var list = session.copies.slice(0, COPIES_LIMIT);
        var pending = list.length;
        var settled = false;
        var lastError = null;
        function finish(error, copy, size) {
            if (settled) return;
            settled = true;
            if (error || !copy) {
                done(error || new Error('ninguna copia declara tamaño'), 0);
                return;
            }
            var rest = [];
            for (var i = 0; i < session.copies.length; i++) {
                if (session.copies[i] !== copy) rest.push(session.copies[i]);
            }
            session.copies = [copy].concat(rest);
            logger('[vod-stream] copia primaria elegida entre ' + list.length + ' espejos');
            done(null, size);
        }
        for (var k = 0; k < list.length; k++) {
            (function (copy) {
                probeCopySize(sid, copy, 0, function (error, size) {
                    pending--;
                    if (error || !(size > 0)) {
                        session.badCopies[copy.url] = true;
                        lastError = error || new Error('sin tamaño');
                        if (pending === 0) finish(lastError, null, 0);
                        return;
                    }
                    finish(null, copy, size);
                });
            })(list[k]);
        }
    }

    // Plan de troceado único por sesión: mide el tamaño total una vez y elige
    // un trozo de al menos HLS_CHUNK_MIN_BYTES alineado a paquetes MPEG-TS de
    // 188 bytes (cada segmento empieza en un byte de sincronía 0x47; un corte a
    // mitad de paquete rompe decodificadores estrictos como el de Roku/Tavo TV).
    function ensurePlan(sid, done) {
        var session = getSession(sid);
        if (!session) {
            done(new Error('sesión finalizada'));
            return;
        }
        if (session.plan) {
            done(null, session.plan);
            return;
        }
        session.planWaiters.push(done);
        if (session.planPending) return;
        session.planPending = true;
        function settle(error, plan) {
            var waiters = session.planWaiters || [];
            session.planWaiters = [];
            session.planPending = false;
            if (error || !plan) {
                var reason = error || new Error('el CDN no declara tamaño');
                for (var i = 0; i < waiters.length; i++) waiters[i](reason);
                return;
            }
            if (!session.plan) session.plan = plan;
            for (var j = 0; j < waiters.length; j++) waiters[j](null, session.plan);
        }
        chooseCopy(sid, session, function (error, size) {
            if (error || !(size > 0)) {
                settle(error, null);
                return;
            }
            var current = getSession(sid) || session;
            if (current.durationSeconds > 0) {
                settle(null, buildPlan(current, size, current.durationSeconds));
                return;
            }
            measurePtsDuration(sid, current.copies[0], size, function (measured) {
                var live = getSession(sid) || session;
                live.ptsDuration = measured > 0 ? measured : 0;
                settle(null, buildPlan(live, size, live.ptsDuration));
            });
        });
    }

    function buildPlan(session, size, measuredDuration) {
        var raw = Math.max(HLS_CHUNK_MIN_BYTES, Math.ceil(size / HLS_CHUNK_TARGET));
        var chunkBytes = Math.ceil(raw / TS_PACKET_BYTES) * TS_PACKET_BYTES;
        var count = Math.max(1, Math.ceil(size / chunkBytes));
        var duration = measuredDuration > 0
            ? measuredDuration
            : (session.durationSeconds > 0
                ? session.durationSeconds
                : Math.max(30, Math.round(size * 8 / TS_ESTIMATED_BITRATE_BPS)));
        var perChunk = duration / count;
        return {
            size: size,
            chunkBytes: chunkBytes,
            count: count,
            duration: duration,
            perChunk: perChunk,
            target: Math.max(1, Math.ceil(perChunk))
        };
    }

    // Lista los PTS (90 kHz) de cada unidad PES de un trozo de MPEG-TS. El
    // trozo puede empezar a mitad de paquete (cola del archivo): se localiza
    // la sincronía buscando tres bytes 0x47 seguidos a 188 de distancia.
    function tsPtsList(buf) {
        var out = [];
        var sync = -1;
        for (var i = 0; i < TS_PACKET_BYTES && i + 3 * TS_PACKET_BYTES <= buf.length; i++) {
            if (buf[i] === 0x47 && buf[i + TS_PACKET_BYTES] === 0x47 &&
                buf[i + 2 * TS_PACKET_BYTES] === 0x47) {
                sync = i;
                break;
            }
        }
        if (sync < 0) return out;
        for (var p = sync; p + TS_PACKET_BYTES <= buf.length; p += TS_PACKET_BYTES) {
            if (buf[p] !== 0x47) continue;
            if (!(buf[p + 1] & 0x40)) continue;              // sólo inicio de PES
            var afc = (buf[p + 3] >> 4) & 3;
            if (afc === 2) continue;                         // sin payload
            var off = p + 4;
            if (afc === 3) off += 1 + buf[p + 4];            // campo de adaptación
            if (off + 14 > p + TS_PACKET_BYTES) continue;
            if (buf[off] !== 0 || buf[off + 1] !== 0 || buf[off + 2] !== 1) continue;
            if (!(buf[off + 7] & 0x80)) continue;            // PTS presente
            var b = buf.subarray(off + 9, off + 14);
            out.push(((b[0] & 0x0e) << 29) | (b[1] << 22) | ((b[2] & 0xfe) << 14) |
                (b[3] << 7) | ((b[4] & 0xfe) >> 1));
        }
        return out;
    }

    // Duración real del título: PTS más antiguo del primer MiB y PTS más
    // nuevo del último MiB. Cualquier fallo devuelve 0 (se estima).
    function measurePtsDuration(sid, copy, size, done) {
        var span = Math.min(TS_DURATION_PROBE_BYTES, size);
        fetchCopySlice(sid, copy, 0, span - 1, span, 0, function (headError, head) {
            if (headError || !head || !head.length) { done(0); return; }
            var tailStart = Math.max(0, size - span);
            fetchCopySlice(sid, copy, tailStart, size - 1, span, 0, function (tailError, tail) {
                if (tailError || !tail || !tail.length) { done(0); return; }
                var first = tsPtsList(head);
                var last = tsPtsList(tail);
                if (!first.length || !last.length) { done(0); return; }
                var startPts = first[0];
                for (var i = 1; i < first.length; i++) if (first[i] < startPts) startPts = first[i];
                var endPts = last[0];
                for (var j = 1; j < last.length; j++) if (last[j] > endPts) endPts = last[j];
                var ticks = ((endPts - startPts) % TS_PTS_WRAP + TS_PTS_WRAP) % TS_PTS_WRAP;
                var seconds = Math.round(ticks / TS_PTS_HZ);
                done(seconds >= 60 && seconds <= 43200 ? seconds : 0);
            });
        });
    }

    // Descarga un tramo pequeño de la copia con Range fijo y sus cabeceras;
    // sigue los mismos redirects aprobados que probeCopySize y corta a maxBytes.
    function fetchCopySlice(sid, copy, start, end, maxBytes, depth, done) {
        var settled = false;
        function finish(error, data) {
            if (settled) return;
            settled = true;
            try { request.destroy(); } catch (_e) { /* socket ya cerrado */ }
            done(error, data);
        }
        if (depth > MAX_REDIRECTS) {
            done(new Error('demasiados redirect'));
            return;
        }
        var parsed;
        try {
            parsed = new URL(copy.url);
        } catch (e) {
            done(new Error('URL de copia no válida'));
            return;
        }
        var headers = copyHeaders(copy);
        headers.Range = 'bytes=' + start + '-' + end;
        var transport = parsed.protocol === 'https:' ? https : http;
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            var status = Number(upstream.statusCode) || 0;
            var location = upstream.headers.location;
            if (String(status).charAt(0) === '3' && location) {
                upstream.resume();
                var absolute;
                try { absolute = new URL(location, copy.url).toString(); } catch (e) { absolute = ''; }
                var nextHost = liveSign.normalizeAuthority(liveSign.authorityOf(absolute));
                var session = getSession(sid);
                if (!absolute || !nextHost || !session ||
                    (session.allowedHosts[nextHost] !== true && !sessionFindCopy(session, absolute))) {
                    finish(new Error('redirect fuera de la sesión'));
                    return;
                }
                session.allowedHosts[nextHost] = true;
                fetchCopySlice(sid, { url: absolute, auth: copy.auth, license: copy.license, ext: copy.ext },
                    start, end, maxBytes, depth + 1, done);
                return;
            }
            if (status !== 200 && status !== 206) {
                upstream.resume();
                finish(new Error('respuesta ' + status));
                return;
            }
            var chunks = [];
            var total = 0;
            upstream.on('data', function (chunk) {
                if (settled) return;
                var room = maxBytes - total;
                if (room <= 0) {
                    finish(null, Buffer.concat(chunks));
                    return;
                }
                var piece = chunk.length > room ? chunk.slice(0, room) : chunk;
                chunks.push(piece);
                total += piece.length;
                if (total >= maxBytes) finish(null, Buffer.concat(chunks));
            });
            upstream.on('end', function () { finish(null, Buffer.concat(chunks)); });
            upstream.on('error', function (error) { finish(error); });
        });
        request.on('timeout', function () {
            finish(new Error('tiempo agotado midiendo la copia'));
        });
        request.on('error', function (error) {
            finish(error);
        });
        request.end();
    }

    // Playlist HLS clásica (VERSION 3, sin BYTERANGE): cada EXTINF apunta a un
    // segmento .ts propio que el servidor recorta del CDN con un Range fijo.
    // Es la forma que entienden todos los reproductores nativos (Roku/Tavo TV,
    // Apple, Android, ExoPlayer, hls.js).
    function buildSegmentPlaylist(sid, plan) {
        var lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-TARGETDURATION:' + plan.target,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD'
        ];
        for (var i = 0; i < plan.count; i++) {
            lines.push('#EXTINF:' + plan.perChunk.toFixed(3) + ',');
            lines.push('/xuper/vod/' + sid + '/seg/' + i + '.ts');
        }
        lines.push('#EXT-X-ENDLIST');
        return lines.join('\n') + '\n';
    }

    // Playlist por rangos (hls.js): todos los EXTINF apuntan a la MISMA copia
    // con `#EXT-X-BYTERANGE`.
    function buildRangePlaylist(sid, session, plan) {
        var primary = session.copies[0];
        var segment = '/xuper/vod/' + sid + '/s/' + base64UrlEncode(primary.url);
        var lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:4',
            '#EXT-X-TARGETDURATION:' + plan.target,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD'
        ];
        for (var i = 0; i < plan.count; i++) {
            var offset = i * plan.chunkBytes;
            var length = Math.min(plan.chunkBytes, plan.size - offset);
            lines.push('#EXTINF:' + plan.perChunk.toFixed(3) + ',');
            lines.push('#EXT-X-BYTERANGE:' + length + '@' + offset);
            lines.push(segment);
        }
        lines.push('#EXT-X-ENDLIST');
        return lines.join('\n') + '\n';
    }

    // ---- GET /seg/{n}.ts -------------------------------------------------------------

    // ---- Caché, adelanto y descargas compartidas de trozos ----------------------------

    function vodCacheGet(session, index) {
        var hit = session.segmentCache[index];
        return hit || null;
    }

    function vodCachePut(session, index, buffer) {
        if (!buffer || !buffer.length) return;
        var pos = session.segmentOrder.indexOf(index);
        if (pos >= 0) session.segmentOrder.splice(pos, 1);
        session.segmentCache[index] = { buf: buffer, at: Date.now() };
        session.segmentOrder.push(index);
        var bytes = 0;
        for (var i = 0; i < session.segmentOrder.length; i++) {
            bytes += ((session.segmentCache[session.segmentOrder[i]] || {}).buf || { length: 0 }).length;
        }
        while (session.segmentOrder.length > VOD_CACHE_MAX ||
               (bytes > VOD_CACHE_BYTES && session.segmentOrder.length > 1)) {
            var drop = session.segmentOrder.shift();
            var gone = session.segmentCache[drop];
            if (gone) bytes -= gone.buf.length;
            delete session.segmentCache[drop];
        }
    }

    function vodActiveJobs(session) {
        var count = 0;
        for (var key in session.segmentJobs) {
            if (Object.prototype.hasOwnProperty.call(session.segmentJobs, key)) count++;
        }
        return count;
    }

    function vodHead(res, job) {
        res.writeHead(200, {
            'Content-Type': job.type,
            'Content-Length': String(job.length),
            'Cache-Control': 'no-store',
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*'
        });
    }

    function vodBroadcastHead(job) {
        for (var i = 0; i < job.subscribers.length; i++) {
            try { vodHead(job.subscribers[i], job); } catch (e) { /* nada */ }
        }
    }

    function vodBroadcastChunk(job, chunk) {
        for (var i = 0; i < job.subscribers.length; i++) {
            try { job.subscribers[i].write(chunk); } catch (e) { /* nada */ }
        }
    }

    function vodBroadcastEnd(job) {
        var list = job.subscribers;
        job.subscribers = [];
        for (var i = 0; i < list.length; i++) {
            try { list[i].end(); } catch (e) { /* nada */ }
        }
    }

    function vodPushChunk(job, chunk) {
        if (job.total + chunk.length <= VOD_CACHE_BYTES) {
            job.chunks.push(chunk);
            job.total += chunk.length;
        }
        vodBroadcastChunk(job, chunk);
    }

    function vodFinishJob(session, job) {
        if (job.done) return;
        job.done = true;
        job.parts = null;
        if (session.segmentJobs[job.index] === job) delete session.segmentJobs[job.index];
        if (job.total === job.length && job.chunks.length) {
            var full = Buffer.concat(job.chunks);
            vodCachePut(session, job.index, full);
            if (vodDisk && job.diskName) vodDisk.put(job.diskName, full);
        }
        vodBroadcastEnd(job);
    }

    function vodFailJob(session, job, status, message) {
        if (job.done) return;
        job.done = true;
        job.parts = null;
        if (session.segmentJobs[job.index] === job) delete session.segmentJobs[job.index];
        var list = job.subscribers;
        job.subscribers = [];
        for (var i = 0; i < list.length; i++) {
            var res = list[i];
            if (!res.headersSent) {
                try {
                    res.writeHead(status || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end(message || 'el servidor del vídeo no respondió');
                } catch (e) { /* nada */ }
            } else {
                try { res.end(); } catch (e2) { /* nada */ }
            }
        }
    }

    // Emite al reproductor las partes ya listas, siempre en orden de bytes.
    function flushVodParts(job) {
        while (job.parts && job.nextPart < job.parts.length && job.parts[job.nextPart].ready) {
            var part = job.parts[job.nextPart];
            job.nextPart++;
            vodPushChunk(job, part.buf);
            part.buf = null;
        }
        return !!(job.parts && job.nextPart >= job.parts.length);
    }

    function vodPartSizes(length) {
        var count = Math.min(VOD_RANGE_MAX_PARTS, Math.max(1, Math.ceil(length / VOD_RANGE_PART_BYTES)));
        var size = Math.ceil(length / count);
        var parts = [];
        for (var i = 0; i < count; i++) {
            var start = i * size;
            var end = Math.min(length - 1, start + size - 1);
            if (start > end) break;
            parts.push({ start: start, end: end, buf: null, ready: false, url: '', tried: null, pending: 0 });
        }
        return parts;
    }

    // Otra copia/espejo viva que todavía no se probó para este tramo.
    function nextVodCopy(session, tried) {
        if (!session.copies || session.copies.length < 2) return null;
        for (var i = 0; i < session.copies.length; i++) {
            var copy = session.copies[i];
            if (!copy || !copy.url) continue;
            if (tried && tried[copy.url]) continue;
            if (session.badCopies && session.badCopies[copy.url]) continue;
            return copy;
        }
        return null;
    }

    // Descarga un tramo (1 MiB) del trozo con Range. Con varios espejos: si el
    // actual no manda cabeceras en VOD_HEDGE_MS se pide el MISMO tramo a otro
    // espejo y gana el que termine primero; si una copia falla, el tramo pasa
    // a la siguiente. `attempt`/`depth` cuentan reintentos y redirects del
    // mismo intento; un intento nuevo (attempt=1, depth=0) cuenta en
    // `part.pending` para no dar el trozo por perdido mientras el otro siga.
    function requestVodPart(session, job, targetUrl, partIndex, attempt, depth, hedge) {
        var part = job.parts && job.parts[partIndex];
        if (!part || job.done) return;
        var parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            vodPartFailed(session, job, partIndex, attempt, true);
            return;
        }
        part.url = targetUrl;
        if (!part.tried) part.tried = Object.create(null);
        var ownCopy = sessionFindCopy(session, targetUrl);
        if (ownCopy) part.tried[ownCopy.url] = true;
        if (attempt === 1 && depth === 0) part.pending = (part.pending || 0) + 1;
        var headers = copyHeaders(ownCopy || session.copies[0]);
        headers.Range = 'bytes=' + (job.offset + part.start) + '-' + (job.offset + part.end);
        var transport = parsed.protocol === 'https:' ? https : http;
        var hedgeTimer = null;
        function clearHedge() {
            if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        }
        if (!hedge && session.copies.length > 1) {
            hedgeTimer = setTimeout(function () {
                hedgeTimer = null;
                if (job.done || !job.parts || part.ready) return;
                var alt = nextVodCopy(session, part.tried);
                if (!alt) return;
                requestVodPart(session, job, alt.url, partIndex, 1, 0, true);
            }, VOD_HEDGE_MS);
            if (hedgeTimer.unref) hedgeTimer.unref();
        }
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            clearHedge();
            var status = Number(upstream.statusCode) || 0;
            var location = upstream.headers.location;
            if (String(status).charAt(0) === '3' && location && depth < MAX_REDIRECTS) {
                upstream.resume();
                var absolute = '';
                try { absolute = new URL(location, targetUrl).toString(); } catch (e) { absolute = ''; }
                var nextHost = absolute ? liveSign.normalizeAuthority(liveSign.authorityOf(absolute)) : '';
                if (absolute && nextHost && (session.allowedHosts[nextHost] === true || sessionFindCopy(session, absolute))) {
                    session.allowedHosts[nextHost] = true;
                    job.url = absolute;
                    part.url = absolute;
                    requestVodPart(session, job, absolute, partIndex, attempt, depth + 1, hedge);
                    return;
                }
                vodPartFailed(session, job, partIndex, attempt, true);
                return;
            }
            if (partIndex === 0 && !job.headed) {
                if (status === 200) {
                    // El CDN ignoró el Range: se baja el archivo entero y se
                    // recorta el tramo sobre la marcha (camino antiguo).
                    relayWholeUpstream(session, job, upstream);
                    return;
                }
                if (status !== 206) {
                    upstream.resume();
                    vodPartFailed(session, job, partIndex, attempt, true);
                    return;
                }
                job.headed = true;
                // El resto de tramos van a la copia que realmente respondió
                // (puede ser el resguardo de otro espejo o la copia de respaldo).
                job.url = targetUrl;
                vodBroadcastHead(job);
                for (var p = 1; p < job.parts.length; p++) {
                    requestVodPart(session, job, job.url, p, 1, 0);
                }
            } else if (status !== 206) {
                upstream.resume();
                vodPartFailed(session, job, partIndex, attempt, true);
                return;
            }
            var chunks = [];
            upstream.on('data', function (chunk) { chunks.push(chunk); });
            upstream.on('end', function () {
                if (job.done || part.ready) return;
                var buf = Buffer.concat(chunks);
                if (buf.length !== part.end - part.start + 1) {
                    vodPartFailed(session, job, partIndex, attempt, buf.length > 0);
                    return;
                }
                part.buf = buf;
                part.ready = true;
                if (flushVodParts(job)) {
                    job.parts = null;
                    vodFinishJob(session, job);
                }
            });
            upstream.on('error', function () { vodPartFailed(session, job, partIndex, attempt); });
        });
        request.on('timeout', function () {
            request.destroy(new Error('trozo: tiempo agotado'));
        });
        request.on('error', function () { clearHedge(); vodPartFailed(session, job, partIndex, attempt); });
        request.end();
    }

    function vodPartFailed(session, job, partIndex, attempt, giveUp) {
        if (job.done) return;
        var part = job.parts && job.parts[partIndex];
        if (part && part.ready) return;
        var url = (part && part.url) || job.url;
        if (!giveUp && attempt < 2) {
            requestVodPart(session, job, url, partIndex, attempt + 1, 0, false);
            return;
        }
        if (part) {
            part.pending = Math.max(0, (part.pending || 1) - 1);
            if (part.pending > 0) return;
        }
        var alt = nextVodCopy(session, part && part.tried);
        if (alt) {
            if (part) part.url = alt.url;
            requestVodPart(session, job, alt.url, partIndex, 1, 0, false);
            return;
        }
        job.parts = null;
        vodFinishJob(session, job);
    }

    // CDN que ignora el Range: llega el archivo completo desde el byte 0; se
    // descarta el prefijo del trozo y se cortan sus bytes.
    function relayWholeUpstream(session, job, upstream) {
        var seen = 0;
        var sent = 0;
        var ended = false;
        if (!job.headed) {
            job.headed = true;
            vodBroadcastHead(job);
        }
        upstream.on('data', function (chunk) {
            if (ended) return;
            var start = 0;
            if (seen < job.offset) {
                var drop = Math.min(job.offset - seen, chunk.length);
                seen += drop;
                start = drop;
            }
            if (start >= chunk.length) return;
            var piece = chunk.slice(start, start + Math.max(0, job.length - sent));
            if (!piece.length) return;
            sent += piece.length;
            vodPushChunk(job, piece);
            if (sent >= job.length) {
                ended = true;
                try { upstream.destroy(); } catch (e) { /* nada */ }
                vodFinishJob(session, job);
            }
        });
        upstream.on('end', function () {
            if (ended) return;
            ended = true;
            vodFinishJob(session, job);
        });
        upstream.on('error', function () {
            if (ended) return;
            ended = true;
            vodFinishJob(session, job);
        });
    }

    function startVodSegmentJob(session, plan, index) {
        var existing = session.segmentJobs[index];
        if (existing) return existing;
        var offset = index * plan.chunkBytes;
        var length = Math.min(plan.chunkBytes, plan.size - offset);
        var job = {
            index: index,
            url: session.copies[0].url,
            offset: offset,
            status: 0,
            type: 'video/mp2t',
            length: length,
            chunks: [],
            total: 0,
            subscribers: [],
            headed: false,
            done: false,
            parts: vodPartSizes(length),
            nextPart: 0,
            diskName: vodDisk ? vodDiskName(session, plan, index) : ''
        };
        session.segmentJobs[index] = job;
        requestVodPart(session, job, job.url, 0, 1, 0);
        return job;
    }

    // Si el trozo está en disco, lo repone en la caché de memoria de la sesión
    // y avisa `done(true)`; si no, `done(false)`.
    function vodDiskLoad(session, plan, index, done) {
        if (!vodDisk) {
            done(false);
            return;
        }
        vodDisk.get(vodDiskName(session, plan, index), function (error, buf) {
            if (buf && buf.length) {
                vodCachePut(session, index, buf);
                logger('[vod-stream] trozo ' + index + ' desde disco (' + buf.length + ' bytes)');
                done(true);
                return;
            }
            done(false);
        });
    }

    // Adelanta los trozos siguientes al que se está viendo. Con el CDN a
    // 3-20 s por trozo de 4 MiB, tener el siguiente ya en memoria es lo que
    // evita las pausas al cargar y al avanzar. Si el trozo ya está en disco
    // (visto por otro cliente) no se vuelve a pedir al CDN.
    function prefetchVodWindow(session, plan, index) {
        for (var k = 1; k <= VOD_PREFETCH_AHEAD; k++) {
            (function (next) {
                if (next < 0 || next >= plan.count) return;
                if (session.segmentCache[next] || session.segmentJobs[next]) return;
                vodDiskLoad(session, plan, next, function (hit) {
                    if (hit || session.expiresAt <= Date.now()) return;
                    if (session.segmentCache[next] || session.segmentJobs[next]) return;
                    if (vodActiveJobs(session) >= VOD_MAX_JOBS) return;
                    startVodSegmentJob(session, plan, next);
                });
            })(index + k);
        }
    }

    function attachVodSubscriber(session, job, res) {
        var cached = vodCacheGet(session, job.index);
        if (cached) {
            vodHead(res, { length: cached.buf.length, type: 'video/mp2t' });
            res.end(cached.buf);
            return;
        }
        if (job.done) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('el trozo no está disponible');
            return;
        }
        job.subscribers.push(res);
        res.on('close', function () {
            var pos = job.subscribers.indexOf(res);
            if (pos >= 0) job.subscribers.splice(pos, 1);
        });
        if (job.headed) {
            try { vodHead(res, job); } catch (e) { /* nada */ }
            for (var i = 0; i < job.chunks.length; i++) {
                try { res.write(job.chunks[i]); } catch (e2) { /* nada */ }
            }
        }
    }

    // Segmento individual: el trozo que pide la playlist 'index.m3u8', servido
    // como archivo completo (200 + Content-Length) desde la caché o desde una
    // descarga compartida por rangos en paralelo.
    function serveSegment(sid, index, req, res) {
        var session = getSession(sid);
        if (!session) {
            respondError(res, 404, 'sesión de reproducción finalizada; vuelve a abrir el título');
            return;
        }
        var primary = session.copies[0];
        if (!primary || primary.ext !== 'ts') {
            respondError(res, 422, 'la sesión no es de copias TS; reproduce la ruta directa');
            return;
        }
        ensurePlan(sid, function (error, plan) {
            if (error || !plan) {
                respondError(res, 502, 'no se pudo medir la copia en el CDN: ' +
                    (error && error.message ? error.message : 'sin tamaño declarado'));
                return;
            }
            if (!(index >= 0) || index >= plan.count) {
                respondError(res, 404, 'segmento fuera de la playlist');
                return;
            }
            var current = getSession(sid);
            if (!current) {
                respondError(res, 404, 'sesión de reproducción finalizada; vuelve a abrir el título');
                return;
            }
            if (req && req.method === 'HEAD') {
                var offset = index * plan.chunkBytes;
                var length = Math.min(plan.chunkBytes, plan.size - offset);
                vodHead(res, { length: length, type: 'video/mp2t' });
                res.end();
                return;
            }
            var cached = vodCacheGet(current, index);
            if (cached) {
                vodHead(res, { length: cached.buf.length, type: 'video/mp2t' });
                res.end(cached.buf);
                prefetchVodWindow(current, plan, index);
                return;
            }
            if (vodDisk) {
                serveSegmentFromDisk(sid, current, plan, index, res);
                return;
            }
            var job = current.segmentJobs[index] || startVodSegmentJob(current, plan, index);
            attachVodSubscriber(current, job, res);
            prefetchVodWindow(current, plan, index);
        });
    }

    // Trozo ya guardado en disco por otro cliente (o por una sesión anterior):
    // se sirve al instante y se repone en la caché de memoria de la sesión.
    function serveSegmentFromDisk(sid, session, plan, index, res) {
        vodDiskLoad(session, plan, index, function (hit) {
            var current = getSession(sid);
            if (!current) {
                respondError(res, 404, 'sesión de reproducción finalizada; vuelve a abrir el título');
                return;
            }
            var cached = vodCacheGet(current, index);
            if (hit && cached) {
                vodHead(res, { length: cached.buf.length, type: 'video/mp2t' });
                res.end(cached.buf);
                prefetchVodWindow(current, plan, index);
                return;
            }
            var job = current.segmentJobs[index] || startVodSegmentJob(current, plan, index);
            attachVodSubscriber(current, job, res);
            prefetchVodWindow(current, plan, index);
        });
    }

    // Medición UNA vez del tamaño total: GET con `Range: bytes=0-1` y las
    // cabeceras de la copia; el total viaja en el `Content-Range` del 206 o,
    // si el CDN ignora el Range, en el Content-Length del 200. Sigue los
    // mismos redirects aprobados que el passthrough (borde CacheFly).
    function probeCopySize(sid, copy, depth, done) {
        var settled = false;
        function finish(error, size) {
            if (settled) return;
            settled = true;
            try { request.destroy(); } catch (_e) { /* socket ya cerrado */ }
            done(error, size);
        }
        if (depth > MAX_REDIRECTS) {
            done(new Error('demasiados redirect'));
            return;
        }
        var parsed;
        try {
            parsed = new URL(copy.url);
        } catch (e) {
            done(new Error('URL de copia no válida'));
            return;
        }
        var headers = copyHeaders(copy);
        headers.Range = 'bytes=0-1';
        var transport = parsed.protocol === 'https:' ? https : http;
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            var status = Number(upstream.statusCode) || 0;
            var location = upstream.headers.location;
            if (String(status).charAt(0) === '3' && location) {
                upstream.resume();
                var absolute;
                try { absolute = new URL(location, copy.url).toString(); } catch (e) { absolute = ''; }
                var nextHost = liveSign.normalizeAuthority(liveSign.authorityOf(absolute));
                var session = getSession(sid);
                if (!absolute || !nextHost || !session ||
                    (session.allowedHosts[nextHost] !== true && !sessionFindCopy(session, absolute))) {
                    finish(new Error('redirect fuera de la sesión'));
                    return;
                }
                session.allowedHosts[nextHost] = true;
                probeCopySize(sid, { url: absolute, auth: copy.auth, license: copy.license, ext: copy.ext }, depth + 1, done);
                return;
            }
            var size = 0;
            var total = /\/(\d+)\s*$/.exec(String(upstream.headers['content-range'] || ''));
            if (status === 206 && total) size = Number(total[1]);
            else if (status === 200 && upstream.headers['content-length']) size = Number(upstream.headers['content-length']);
            if (size > 0) finish(null, size);
            else finish(new Error('el CDN no declara tamaño (status ' + status + ')'));
        });
        request.on('timeout', function () {
            finish(new Error('tiempo agotado midiendo la copia'));
        });
        request.on('error', function (error) {
            finish(error);
        });
        request.end();
    }

    function respondPlaylist(res, text, req) {
        res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(req && req.method === 'HEAD' ? undefined : text);
    }

    function copyHeaders(copy) {
        var headers = {
            'Content-Auth': copy.auth,
            'Content-License': copy.license
        };
        for (var key in VOD_HEADERS) {
            if (Object.prototype.hasOwnProperty.call(VOD_HEADERS, key)) headers[key] = VOD_HEADERS[key];
        }
        return headers;
    }

    // El CDN ignoró el Range pedido: se descarta el prefijo `skip` y se cortan
    // los `limit` bytes del segmento; al completarlos se cierra la copia del CDN.
    function relayRange(upstream, res, skip, limit) {
        var seen = 0;
        var sent = 0;
        var ended = false;
        function done() {
            if (ended) return;
            ended = true;
            try { upstream.destroy(); } catch (_e) {}
            try { res.end(); } catch (_e2) {}
        }
        upstream.on('data', function (chunk) {
            if (ended) return;
            var start = 0;
            if (seen < skip) {
                var drop = Math.min(skip - seen, chunk.length);
                seen += drop;
                start = drop;
            }
            if (start >= chunk.length) return;
            var piece = chunk.slice(start, start + Math.max(0, limit - sent));
            if (piece.length) {
                sent += piece.length;
                if (!res.write(piece)) {
                    upstream.pause();
                    res.once('drain', function () { if (!ended) upstream.resume(); });
                }
            }
            if (sent >= limit) done();
        });
        upstream.on('end', done);
        upstream.on('error', done);
    }

    // req viaja por si el <video> pide Range (seek/arranque de progressive):
    // el `range` del reproductor se reenvía TAL CUAL al CDN y el 206 +
    // Content-Range del CDN pasan al reproductor sin tocar nada.
    function fetchUpstream(sid, clientReq, res, targetUrl, depth, opts) {
        var session = getSession(sid);
        if (!session) {
            respondError(res, 404, 'sesión finalizada durante la transferencia');
            return;
        }
        var parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            respondError(res, 500, 'URL de copia no válida');
            return;
        }
        var headers = copyHeaders(sessionFindCopy(session, targetUrl) || session.copies[0]);
        var fixedRange = opts && opts.range ? opts.range : '';
        var range = fixedRange || (clientReq && (clientReq.headers || {})['range']);
        if (range) headers.Range = String(range).trim();
        var transport = parsed.protocol === 'https:' ? https : http;
        var request = transport.request(parsed, {
            method: 'GET',
            headers: headers,
            timeout: UPSTREAM_TIMEOUT_MS
        }, function (upstream) {
            var location = upstream.headers.location;
            if (String(upstream.statusCode).charAt(0) === '3' && location && depth < MAX_REDIRECTS) {
                upstream.resume();
                var absolute;
                try { absolute = new URL(location, targetUrl).toString(); } catch (e) { absolute = ''; }
                var nextHost = liveSign.normalizeAuthority(liveSign.authorityOf(absolute));
                if (absolute && nextHost && (session.allowedHosts[nextHost] === true || sessionFindCopy(session, absolute))) {
                    // El CDN mueve el par a su borde (CacheFly): host nuevo de la
                    // MISMA señal, aprobado para esta sesión y con sus cabeceras.
                    session.allowedHosts[nextHost] = true;
                    fetchUpstream(sid, clientReq, res, absolute, depth + 1, opts);
                    return;
                }
                respondError(res, 502, 'redirección del CDN fuera de la sesión');
                return;
            }
            var responseHeaders = {
                'Content-Type': (opts && opts.contentType) || upstream.headers['content-type'] || 'video/mp4',
                'Cache-Control': 'no-store',
                // El reproductor re-pide con Range si el 200 declara soporte.
                'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
                'Access-Control-Allow-Origin': '*'
            };
            var status = Number(upstream.statusCode) || 0;
            if (opts && opts.normalize200) {
                // Segmento pedido como archivo completo: el Range fijo es
                // interno, así que el reproductor recibe 200 y nunca un 206.
                if (status === 206) {
                    status = 200;
                    if (upstream.headers['content-length']) responseHeaders['content-length'] = upstream.headers['content-length'];
                } else if (status === 200) {
                    responseHeaders['content-length'] = String(opts.limit);
                    res.writeHead(200, responseHeaders);
                    if (clientReq && clientReq.method === 'HEAD') {
                        upstream.destroy();
                        res.end();
                        return;
                    }
                    relayRange(upstream, res, opts.skip || 0, opts.limit);
                    return;
                }
            } else {
                // El 206/416 SIN Content-Range rompe al <video>: los campos de
                // trozo viajan junto al estado del CDN, y los tamaños también.
                if (upstream.headers['content-range']) responseHeaders['content-range'] = upstream.headers['content-range'];
                if (upstream.headers['content-length']) responseHeaders['content-length'] = upstream.headers['content-length'];
            }
            res.writeHead(status, responseHeaders);
            if (clientReq && clientReq.method === 'HEAD') {
                upstream.resume();
                res.end();
                return;
            }
            upstream.on('error', function () { try { res.end(); } catch (_e) {} });
            upstream.pipe(res);
        });
        request.on('timeout', function () {
            request.destroy(new Error('copiado: tiempo agotado'));
        });
        request.on('error', function (error) {
            if (res.headersSent) {
                try { res.end(); } catch (_e2) {}
                return;
            }
            respondError(res, 502, 'el servidor del vídeo no respondió: ' +
                (error && error.message && error.message.indexOf('timeout') >= 0 ? 'tiempo agotado' : 'error de red'));
        });
        request.end();
    }

    function sessionFindCopy(session, url) {
        for (var i = 0; i < session.copies.length; i++) {
            if (session.copies[i].url === url) return session.copies[i];
        }
        return null;
    }

    function tally() {
        var count = 0;
        for (var key in sessions) {
            if (Object.prototype.hasOwnProperty.call(sessions, key)) count++;
        }
        return count;
    }

    return { handle: handle, sessionCount: tally };
}

module.exports = { createVodStreamManager: createVodStreamManager };
