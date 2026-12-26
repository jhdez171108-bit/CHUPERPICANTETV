/**
 * Miniaturas de portadas del portal servidas en el mismo origen que la app.
 *
 * El portal entrega los pósters como PNG de 1920×1080 de 2–5 MiB que la UI
 * pinta en tarjetas de 240×362. El CDN ignora cualquier parámetro de resize,
 * así que la única forma de aligerarlos es descargarlos una vez aquí,
 * recortarlos al tamaño pedido y recodificarlos a JPEG (image-codec.js).
 *
 * Ruta: GET /xuper/image?url=<póster>&w=<ancho>&h=<alto>
 *   - Solo acepta URLs de póster del portal (https, /public/images/<archivo>),
 *     sin puerto, credenciales, IP literal ni localhost.
 *   - Si el host original no responde (algunos pósters rotan a hosts con DNS
 *     caído), reintenta la misma ruta en los espejos conocidos del propio
 *     portal. Los hosts sanos se recuerdan en memoria; los caídos entran en
 *     enfriamiento temporal.
 *   - Caché en memoria (LRU por bytes) + disco (con TTL y tope), single-flight
 *     por miniatura pedida, ETag/304 y Cache-Control inmutable de 7 días.
 *   - Logs únicamente con estado, origen de caché, ordinal de intento, tiempo
 *     y bytes: jamás la URL, el host, el nombre de archivo ni la consulta.
 *
 * XUPER_PROXY_IMAGES=false desactiva la ruta (el front cae a las URLs
 * originales del portal). XUPER_PROXY_IMAGE_CACHE_DIR y
 * XUPER_PROXY_IMAGE_MIRRORS permiten cambiar carpeta y espejos.
 */
'use strict';

var crypto = require('crypto');
var fs = require('fs');
var https = require('https');
var os = require('os');
var path = require('path');
var codec = require('./image-codec');

var ROUTE_PATH = '/xuper/image';
var POSTER_URL_RE = /^https:\/\/[a-z0-9.-]+\/public\/images\/[a-z0-9_-][a-z0-9_.-]*$/i;
var HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
var IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

var DEFAULT_MIRRORS = [
    'cftpbe.39114gi1.com',
    'rsoinrbinevu.sk2udp5ku.com',
    'joqotx.p27i1en9.com'
];

var DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
var DEFAULT_MEMORY_MAX_BYTES = 48 * 1024 * 1024;
var DEFAULT_DISK_MAX_BYTES = 256 * 1024 * 1024;
var DEFAULT_TIMEOUT_MS = 12000;
var DEFAULT_MAX_SOURCE_BYTES = 12 * 1024 * 1024;
var DEFAULT_QUALITY = 72;
var MAX_MIRRORS = 8;
var MIN_SIDE = 16;
var MAX_SIDE = 1600;
var MAX_PIXELS = 2000000;
var HOST_COOLDOWN_MS = 10 * 60 * 1000;
var HOST_FAILURES_FOR_COOLDOWN = 2;
var PRUNE_EVERY_WRITES = 16;
var CODE_VERSION = 'v1';

function isPosterUrl(value) {
    if (typeof value !== 'string') return false;
    var text = value.trim();
    if (!text || text.length > 512 || !POSTER_URL_RE.test(text)) return false;
    var parsed;
    try {
        parsed = new URL(text);
    } catch (e) {
        return false;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    if (parsed.port) return false;
    if (!isValidHost(parsed.hostname)) return false;
    if (parsed.search || parsed.hash) return false;
    return parsed.pathname.indexOf('/public/images/') === 0;
}

function isValidHost(host) {
    if (!host || typeof host !== 'string') return false;
    var value = host.trim().toLowerCase();
    if (!value || value.length > 253 || value.indexOf('..') >= 0) return false;
    if (!HOST_RE.test(value)) return false;
    if (IPV4_RE.test(value) || value.indexOf(':') >= 0) return false;
    if (value === 'localhost' || value.slice(-10) === '.localhost') return false;
    return true;
}

function parsePositiveInt(raw, min, max) {
    if (raw === null || typeof raw === 'undefined' || raw === '') return null;
    if (!/^\d{1,5}$/.test(String(raw))) return NaN;
    var value = parseInt(raw, 10);
    if (!isFinite(value) || value < min || value > max) return NaN;
    return value;
}

function imageQueryError(code, status) {
    var error = new Error(code);
    error.code = code;
    error.status = status || 400;
    return error;
}

/**
 * Valida la consulta de /xuper/image. Devuelve { url, width, height, quality }
 * o lanza un error con status 400. No incluye la URL en los mensajes.
 */
function parseImageQuery(rawUrl) {
    var parsed;
    try {
        parsed = new URL(String(rawUrl || ''), 'http://xuper.local');
    } catch (e) {
        throw imageQueryError('parametros', 400);
    }
    if (parsed.pathname !== ROUTE_PATH) throw imageQueryError('ruta', 404);
    var poster = parsed.searchParams.get('url') || '';
    if (!isPosterUrl(poster)) throw imageQueryError('url_no_permitida', 400);
    var width = parsePositiveInt(parsed.searchParams.get('w'), MIN_SIDE, MAX_SIDE);
    if (!width || width !== width) throw imageQueryError('ancho_invalido', 400);
    var heightRaw = parsed.searchParams.get('h');
    var height = 0;
    if (heightRaw !== null && heightRaw !== '') {
        height = parsePositiveInt(heightRaw, MIN_SIDE, MAX_SIDE);
        if (!height || height !== height) throw imageQueryError('alto_invalido', 400);
    }
    var quality = DEFAULT_QUALITY;
    var qualityRaw = parsed.searchParams.get('q');
    if (qualityRaw !== null && qualityRaw !== '') {
        quality = parsePositiveInt(qualityRaw, 40, 90);
        if (!quality || quality !== quality) throw imageQueryError('calidad_invalida', 400);
    }
    var pixels = width * (height || width);
    if (pixels > MAX_PIXELS) throw imageQueryError('tamano_excesivo', 400);
    return {
        url: poster,
        pathname: new URL(poster).pathname,
        width: width,
        height: height,
        quality: quality
    };
}

function safeErrorToken(error) {
    var code = error && error.code ? String(error.code) : '';
    if (/^http_\d{3}$/.test(code)) return code;
    if (/^(timeout|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EPIPE|too_large|formato|red)$/.test(code)) {
        return code;
    }
    return 'red';
}

function sha1(buffer) {
    return crypto.createHash('sha1').update(buffer).digest('hex');
}

function etagMatches(headerValue, etag) {
    if (!headerValue) return false;
    var raw = String(headerValue).trim();
    if (raw === '*') return true;
    var parts = raw.split(',');
    for (var i = 0; i < parts.length; i++) {
        var candidate = parts[i].trim();
        if (candidate.indexOf('W/') === 0) candidate = candidate.slice(2).trim();
        if (candidate === etag) return true;
    }
    return false;
}

/**
 * Transporte HTTPS por defecto. Sin redirecciones (un 3xx es fallo), con
 * tope de bytes y tiempo total: una respuesta lenta no retiene el worker.
 */
function defaultTransport(urlString, options) {
    options = options || {};
    var timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    var maxBytes = options.maxBytes || DEFAULT_MAX_SOURCE_BYTES;
    return new Promise(function (resolve, reject) {
        var target;
        try {
            target = new URL(urlString);
        } catch (e) {
            reject(imageQueryError('red', 502));
            return;
        }
        if (target.protocol !== 'https:') {
            reject(imageQueryError('red', 502));
            return;
        }
        var settled = false;
        var timer = null;
        function finish(error, result) {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (error) reject(error);
            else resolve(result);
        }
        function fail(code) {
            var error = new Error(code);
            error.code = code;
            return error;
        }
        var req = https.request({
            protocol: 'https:',
            hostname: target.hostname,
            port: 443,
            path: target.pathname + target.search,
            method: 'GET',
            headers: {
                'User-Agent': 'XuperImageProxy/1.0',
                'Accept': 'image/*,*/*;q=0.8'
            }
        }, function (res) {
            var status = res.statusCode || 0;
            if (status < 200 || status >= 300) {
                res.resume();
                finish(fail('http_' + status));
                return;
            }
            var chunks = [];
            var total = 0;
            res.on('data', function (chunk) {
                if (settled) return;
                total += chunk.length;
                if (total > maxBytes) {
                    req.destroy();
                    finish(fail('too_large'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', function () {
                if (!res.complete) {
                    finish(fail('red'));
                    return;
                }
                finish(null, {
                    status: status,
                    body: Buffer.concat(chunks),
                    headers: res.headers || {}
                });
            });
            res.on('error', function (error) {
                finish(fail(safeErrorToken(error)));
            });
        });
        timer = setTimeout(function () {
            var error = fail('timeout');
            req.destroy();
            finish(error);
        }, timeoutMs);
        req.on('error', function (error) {
            finish(fail(safeErrorToken(error)));
        });
        req.end();
    });
}

function createImageCache(options) {
    options = options || {};
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var transport = typeof options.transport === 'function' ? options.transport : defaultTransport;
    var ttlMs = options.ttlMs || DEFAULT_TTL_MS;
    var memoryMaxBytes = options.memoryMaxBytes || DEFAULT_MEMORY_MAX_BYTES;
    var diskMaxBytes = options.diskMaxBytes || DEFAULT_DISK_MAX_BYTES;
    var timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    var maxSourceBytes = options.maxSourceBytes || DEFAULT_MAX_SOURCE_BYTES;
    var cacheDir = options.cacheDir || process.env.XUPER_PROXY_IMAGE_CACHE_DIR ||
        path.join(os.tmpdir(), 'xuper-image-cache');

    var mirrorHosts = [];
    var seedMirrors = Array.isArray(options.mirrors) ? options.mirrors : DEFAULT_MIRRORS;
    for (var m = 0; m < seedMirrors.length; m++) {
        var seed = String(seedMirrors[m] || '').trim().toLowerCase();
        if (isValidHost(seed) && mirrorHosts.indexOf(seed) < 0) mirrorHosts.push(seed);
    }
    mirrorHosts = mirrorHosts.slice(0, MAX_MIRRORS);

    var hostHealth = Object.create(null);
    var memory = new Map();
    var memoryBytes = 0;
    var inFlight = new Map();
    var transformChain = Promise.resolve();
    var diskReady = false;
    var tmpCounter = 0;
    var writesSincePrune = 0;
    var prunePromise = null;
    var stopped = false;

    function log(line) {
        try { logger(line); } catch (e) { /* el log nunca rompe la petición */ }
    }

    function keyFor(query) {
        return CODE_VERSION + '|' + query.url + '|' + query.width + 'x' + query.height + '|q' + query.quality;
    }

    function noteHostHealthy(host) {
        delete hostHealth[host];
        var index = mirrorHosts.indexOf(host);
        if (index >= 0) mirrorHosts.splice(index, 1);
        mirrorHosts.unshift(host);
        if (mirrorHosts.length > MAX_MIRRORS) mirrorHosts.length = MAX_MIRRORS;
    }

    function noteHostFailed(host) {
        if (stopped) return;
        var state = hostHealth[host] || (hostHealth[host] = { failures: 0, until: 0 });
        state.failures += 1;
        if (state.failures >= HOST_FAILURES_FOR_COOLDOWN) {
            state.until = Date.now() + HOST_COOLDOWN_MS;
        }
        var index = mirrorHosts.indexOf(host);
        if (index >= 0) {
            mirrorHosts.splice(index, 1);
            mirrorHosts.push(host);
        }
    }

    function hostCoolingDown(host) {
        var state = hostHealth[host];
        return !!(state && state.until > Date.now());
    }

    function candidateHosts(originalHost) {
        var hosts = [];
        if (!hostCoolingDown(originalHost)) hosts.push(originalHost);
        for (var i = 0; i < mirrorHosts.length; i++) {
            var host = mirrorHosts[i];
            if (host === originalHost || hosts.indexOf(host) >= 0) continue;
            if (hostCoolingDown(host)) continue;
            hosts.push(host);
            if (hosts.length >= 1 + MAX_MIRRORS) break;
        }
        if (!hosts.length) {
            hosts.push(originalHost);
            for (var j = 0; j < mirrorHosts.length; j++) {
                if (hosts.indexOf(mirrorHosts[j]) < 0) hosts.push(mirrorHosts[j]);
            }
        }
        return hosts;
    }

    function fetchSource(query) {
        var originalHost = new URL(query.url).hostname;
        var hosts = candidateHosts(originalHost);
        var lastToken = 'red';
        function attempt(index) {
            if (index >= hosts.length) {
                var error = imageQueryError('sin_fuente', 502);
                error.detail = lastToken;
                error.attempts = index;
                return Promise.reject(error);
            }
            var host = hosts[index];
            var target = 'https://' + host + query.pathname;
            return transport(target, { timeoutMs: timeoutMs, maxBytes: maxSourceBytes }).then(function (res) {
                if (!res || res.status !== 200 || !res.body || !res.body.length) {
                    var httpError = imageQueryError('red', 502);
                    httpError.code = 'http_' + ((res && res.status) || 0);
                    throw httpError;
                }
                var format = codec.sniffFormat(res.body);
                if (!format) throw imageQueryError('formato', 502);
                noteHostHealthy(host);
                return {
                    body: res.body,
                    format: format,
                    attempt: index + 1
                };
            }).catch(function (error) {
                var token = safeErrorToken(error);
                lastToken = token;
                noteHostFailed(host);
                if (index + 1 >= hosts.length) {
                    var finalError = imageQueryError('sin_fuente', 502);
                    finalError.detail = token;
                    finalError.attempts = index + 1;
                    throw finalError;
                }
                return attempt(index + 1);
            });
        }
        return attempt(0);
    }

    function scheduleTransform(fn) {
        var job = transformChain.then(function () {
            return new Promise(function (resolve, reject) {
                setImmediate(function () {
                    try {
                        resolve(fn());
                    } catch (error) {
                        reject(error);
                    }
                });
            });
        });
        transformChain = job.then(function () {}, function () {});
        return job;
    }

    function memoryGet(key) {
        var entry = memory.get(key);
        if (!entry) return null;
        if (Date.now() - entry.storedAt > ttlMs) {
            memory.delete(key);
            memoryBytes -= entry.buffer.length;
            return null;
        }
        memory.delete(key);
        memory.set(key, entry);
        return entry;
    }

    function memorySet(key, entry) {
        if (memoryMaxBytes <= 0 || entry.buffer.length > memoryMaxBytes) return;
        if (memory.has(key)) {
            memoryBytes -= memory.get(key).buffer.length;
            memory.delete(key);
        }
        memory.set(key, entry);
        memoryBytes += entry.buffer.length;
        while (memoryBytes > memoryMaxBytes && memory.size) {
            var oldestKey = memory.keys().next().value;
            var oldest = memory.get(oldestKey);
            memoryBytes -= oldest.buffer.length;
            memory.delete(oldestKey);
        }
    }

    function diskPathFor(hash) {
        return path.join(cacheDir, hash + '.img');
    }

    function ensureDiskDir() {
        if (diskReady) return Promise.resolve();
        return fs.promises.mkdir(cacheDir, { recursive: true }).then(function () {
            diskReady = true;
        }, function () {
            diskReady = false;
        });
    }

    function readDisk(hash) {
        var file = diskPathFor(hash);
        return fs.promises.stat(file).then(function (stat) {
            if (!stat.isFile() || Date.now() - stat.mtimeMs > ttlMs) return null;
            return fs.promises.readFile(file).then(function (buffer) {
                if (!buffer || !buffer.length) return null;
                var format = codec.sniffFormat(buffer);
                if (!format) return null;
                return {
                    buffer: buffer,
                    contentType: codec.contentTypeFor(format),
                    etag: '"' + sha1(buffer) + '"',
                    storedAt: stat.mtimeMs
                };
            });
        }).catch(function () {
            return null;
        });
    }

    function writeDisk(hash, buffer) {
        return ensureDiskDir().then(function () {
            if (!diskReady) return;
            var target = diskPathFor(hash);
            tmpCounter += 1;
            var tmp = path.join(cacheDir, hash + '.' + process.pid + '.' + tmpCounter + '.tmp');
            return fs.promises.writeFile(tmp, buffer).then(function () {
                return fs.promises.rename(tmp, target);
            }).catch(function () {
                return fs.promises.unlink(tmp).catch(function () {}) ;
            }).then(function () {
                writesSincePrune += 1;
                if (writesSincePrune >= PRUNE_EVERY_WRITES) {
                    writesSincePrune = 0;
                    pruneDisk().catch(function () {});
                }
            });
        }).catch(function () {});
    }

    function pruneDisk() {
        if (prunePromise) return prunePromise;
        prunePromise = fs.promises.readdir(cacheDir, { withFileTypes: true }).then(function (entries) {
            var now = Date.now();
            var files = [];
            var jobs = [];
            var removed = 0;
            entries.forEach(function (entry) {
                if (!entry.isFile()) return;
                var name = entry.name;
                if (!/\.(img|tmp)$/.test(name)) return;
                var file = path.join(cacheDir, name);
                jobs.push(fs.promises.stat(file).then(function (stat) {
                    if (!stat.isFile()) return;
                    if (/\.tmp$/.test(name)) {
                        if (now - stat.mtimeMs > 5 * 60 * 1000) {
                            removed += 1;
                            return fs.promises.unlink(file).catch(function () {});
                        }
                        return;
                    }
                    if (now - stat.mtimeMs > ttlMs) {
                        removed += 1;
                        return fs.promises.unlink(file).catch(function () {});
                    }
                    files.push({ file: file, size: stat.size, mtimeMs: stat.mtimeMs });
                }).catch(function () {}));
            });
            return Promise.all(jobs).then(function () {
                var total = 0;
                for (var i = 0; i < files.length; i++) total += files[i].size;
                if (total > diskMaxBytes) {
                    files.sort(function (a, b) { return a.mtimeMs - b.mtimeMs; });
                    var chain = Promise.resolve();
                    for (var j = 0; j < files.length && total > diskMaxBytes; j++) {
                        total -= files[j].size;
                        removed += 1;
                        chain = chain.then((function (file) {
                            return function () { return fs.promises.unlink(file).catch(function () {}); };
                        })(files[j].file));
                    }
                    return chain;
                }
                return null;
            }).then(function () {
                return { removed: removed, files: files.length };
            });
        }).catch(function () {
            return { removed: 0, files: 0 };
        }).then(function (summary) {
            prunePromise = null;
            return summary;
        }, function () {
            prunePromise = null;
            return { removed: 0, files: 0 };
        });
        return prunePromise;
    }

    function buildEntry(source, query, key, hash) {
        var result;
        var decodeFailed = '';
        try {
            result = codec.transformImage(source.body, {
                width: query.width,
                height: query.height,
                quality: query.quality
            });
        } catch (error) {
            decodeFailed = (error && error.message) || 'codec';
            result = {
                buffer: source.body,
                contentType: codec.contentTypeFor(source.format) || 'image/png',
                format: source.format,
                resized: false
            };
        }
        var entry = {
            buffer: result.buffer,
            contentType: result.contentType || 'image/jpeg',
            etag: '"' + sha1(result.buffer) + '"',
            storedAt: Date.now(),
            cacheKey: key,
            cacheHash: hash,
            resized: result.resized !== false && !decodeFailed,
            width: result.width || query.width,
            height: result.height || query.height,
            sourceFormat: source.format,
            decodeFailed: decodeFailed
        };
        memorySet(key, entry);
        return writeDisk(hash, entry.buffer).then(function () {
            return entry;
        });
    }

    function getThumbnail(query) {
        var key = keyFor(query);
        var hash = sha1(key);

        var cached = memoryGet(key);
        if (cached) {
            return Promise.resolve({
                buffer: cached.buffer,
                contentType: cached.contentType,
                etag: cached.etag,
                origin: 'memoria',
                width: cached.width,
                height: cached.height,
                resized: cached.resized,
                attempts: 0
            });
        }

        if (inFlight.has(key)) return inFlight.get(key);

        var pending = readDisk(hash).then(function (diskEntry) {
            if (diskEntry) {
                var entry = {
                    buffer: diskEntry.buffer,
                    contentType: diskEntry.contentType,
                    etag: diskEntry.etag,
                    storedAt: diskEntry.storedAt,
                    cacheKey: key,
                    cacheHash: hash,
                    resized: diskEntry.contentType === 'image/jpeg',
                    width: query.width,
                    height: query.height,
                    attempts: 0
                };
                memorySet(key, entry);
                return {
                    buffer: entry.buffer,
                    contentType: entry.contentType,
                    etag: entry.etag,
                    origin: 'disco',
                    width: entry.width,
                    height: entry.height,
                    resized: entry.resized,
                    attempts: 0
                };
            }
            return fetchSource(query).then(function (source) {
                return scheduleTransform(function () {
                    return buildEntry(source, query, key, hash);
                }).then(function (built) {
                    return {
                        buffer: built.buffer,
                        contentType: built.contentType,
                        etag: built.etag,
                        origin: 'nuevo',
                        width: built.width,
                        height: built.height,
                        resized: built.resized,
                        attempts: source.attempt,
                        sourceFormat: built.sourceFormat,
                        decodeFailed: built.decodeFailed
                    };
                });
            });
        }).then(function (result) {
            inFlight.delete(key);
            return result;
        }, function (error) {
            inFlight.delete(key);
            throw error;
        });

        inFlight.set(key, pending);
        return pending;
    }

    function isRoute(rawUrl) {
        return String(rawUrl || '').split('?')[0] === ROUTE_PATH;
    }

    function sendText(res, status, text, extraHeaders) {
        var headers = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': Buffer.byteLength(text),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        };
        if (extraHeaders) {
            Object.keys(extraHeaders).forEach(function (name) { headers[name] = extraHeaders[name]; });
        }
        res.writeHead(status, headers);
        res.end(text);
    }

    function handle(req, res) {
        var method = String(req.method || 'GET').toUpperCase();
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'If-None-Match');
        res.setHeader('Access-Control-Max-Age', '86400');
        if (method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }
        if (method !== 'GET' && method !== 'HEAD') {
            sendText(res, 405, 'método no permitido', { 'Allow': 'GET, HEAD, OPTIONS' });
            return;
        }
        var query;
        try {
            query = parseImageQuery(req.url);
        } catch (error) {
            var status = error && error.status ? error.status : 400;
            log('[imagen] estado=' + status + ' motivo=' + ((error && error.code) || 'parametros'));
            sendText(res, status, status === 404 ? 'ruta no encontrada' : 'petición de imagen no válida');
            return;
        }
        var started = Date.now();
        getThumbnail(query).then(function (result) {
            var elapsed = Date.now() - started;
            var inm = req.headers && req.headers['if-none-match'];
            if (etagMatches(inm, result.etag)) {
                res.writeHead(304, {
                    'ETag': result.etag,
                    'Cache-Control': 'public, max-age=604800, immutable',
                    'X-Content-Type-Options': 'nosniff'
                });
                res.end();
                log('[imagen] estado=304 origen=' + result.origin + ' ms=' + elapsed);
                return;
            }
            res.writeHead(200, {
                'Content-Type': result.contentType,
                'Content-Length': result.buffer.length,
                'Cache-Control': 'public, max-age=604800, immutable',
                'ETag': result.etag,
                'X-Content-Type-Options': 'nosniff'
            });
            if (method === 'HEAD') res.end();
            else res.end(result.buffer);
            log('[imagen] estado=200 origen=' + result.origin +
                ' intento=' + (result.attempts || 0) +
                ' ms=' + elapsed +
                ' bytes=' + result.buffer.length +
                ' tam=' + query.width + 'x' + (query.height || query.width) +
                (result.decodeFailed ? ' recodificado=no' : ''));
        }).catch(function (error) {
            var elapsed = Date.now() - started;
            var status = error && error.status ? error.status : 502;
            var reason = (error && error.code) || 'error';
            if (error && error.detail) reason += ':' + error.detail;
            log('[imagen] estado=' + status + ' motivo=' + reason +
                ' intentos=' + ((error && error.attempts) || 1) + ' ms=' + elapsed);
            sendText(res, status, status === 400 ? 'petición de imagen no válida' : 'imagen no disponible');
        });
    }

    function stop() {
        stopped = true;
        memory.clear();
        memoryBytes = 0;
        inFlight.clear();
        hostHealth = Object.create(null);
    }

    // Limpieza inicial en segundo plano (vencidos y tope de disco).
    pruneDisk().catch(function () {});

    return {
        handle: handle,
        isRoute: isRoute,
        getThumbnail: getThumbnail,
        parseImageQuery: parseImageQuery,
        pruneDisk: pruneDisk,
        stop: stop,
        cacheDir: cacheDir,
        mirrors: function () { return mirrorHosts.slice(); }
    };
}

module.exports = {
    createImageCache: createImageCache,
    isPosterUrl: isPosterUrl,
    isValidHost: isValidHost,
    parseImageQuery: parseImageQuery,
    etagMatches: etagMatches,
    defaultMirrors: DEFAULT_MIRRORS,
    ROUTE_PATH: ROUTE_PATH
};
