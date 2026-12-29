/**
 * DCS domain resolver for the Xuper proxy (server-side).
 *
 * What it does and why it lives in the backend:
 *   - The real APK never talks to a fixed portal host directly. On boot it
 *     runs the DCS handshake (N1 -> V1) against the bootstrap portals and the
 *     V1 response delivers the *current* portal hosts per business
 *     (LogResult{global, group}, business_entry "portal"), which is the flow
 *     recovered from v2/a.java, b3/e.java, z2/a.java and a3/a.java.
 *   - Reproducing that handshake in the backend keeps the procurement decision
 *     on the server: the browser still sends only relative /api/portalCore/*
 *     URLs and never chooses an upstream (same property the proxy already
 *     provides for the fixed portals).
 *   - If the handshake fails, the resolver falls back to the two fixed
 *     recovered portals — exactly the v2.a.c() behaviour of returning to the
 *     bootstrap pair when no DCS domains are usable.
 *
 * Wire format (verified live against the operator's DCS):
 *   - POST https://{portal}/n1/{fake1}/{fake2} and /v1/{fake1}/{fake2},
 *     Content-Type: application/json;charset=utf-8, header "ETag".
 *     ETag is the MD5 of the previous *plain* `log` JSON of the same kind:
 *     the raw AES envelope is what gets cached (v2.a u()/w() store it as-is)
 *     and c3.g.a() decrypts on read, so v2.a s() hashes the decrypted text —
 *     "n1_log" (N1Random JSON) for N1 via v2.a.i(), "log" (LogResult JSON)
 *     for V1 via v2.a.f(). Both are empty on first boot, which is what a
 *     clean install sends.
 *   - Body: {"s": "<AES-CBC b64>", "status": 0}; AES-128 key "b972E8a5A4e0e8Ff"
 *     with a random 16-byte IV prepended to the ciphertext (c3/a.java).
 *   - N1 answer log -> N1Random{random}; V1 answer log -> LogResult.
 *   - fake1/fake2 are random picks from the two fixed lists in c3/k.java
 *     (the APK randomises them per call; any element is accepted).
 *   - The APK retries on the backup retrofit for every failure EXCEPT
 *     304/500/404/400/506/401 HTTP responses (z2.a onErrorResumeNext), so
 *     those statuses skip the backup handshake here too.
 *
 * Privacy: the handshake carries no user identity — sn, user_id and
 * user_identity are empty strings exactly like a clean first boot, and no
 * user data is ever needed or sent.
 */
'use strict';

var crypto = require('crypto');
var https = require('https');

var DCS_KEY = Buffer.from('b972E8a5A4e0e8Ff', 'utf8');

// c3.k.b() / c3.k.c() — the fake path segments are picked at random by the APK.
var FAKE_ONE = ['googleadservices', 'googleapis', 'googleanalysis', 'googleadmob', 'googleMessaging', 'umengacs', 'aws'];
var FAKE_TWO = ['log?s=', 'rpc?alt=json', 'vpkg?asfast=true', 'zip?g=true', 'log_event'];

var TIMEOUT_MS = 15000;
var MAX_RESPONSE_BYTES = 512 * 1024;

// z2.a onErrorResumeNext: failure codes after which the APK does NOT retry
// on the backup retrofit.
var NO_BACKUP_STATUSES = { 304: true, 500: true, 404: true, 400: true, 506: true, 401: true };

/**
 * The sun.misc-style lax Base64 decoder (dc/a.java). Invalid characters map to
 * -1 and the 4-char atom is still processed; the key stops at 24 bytes.
 * Auto-checked against the derived value recovered in the analysis
 * (PORTAL_KEY metadata -> UUID -> these bytes).
 */
function jdkLaxDecode(str) {
    var table = {};
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var i, code;
    for (i = 0; i < 64; i++) table[alphabet.charCodeAt(i)] = i;
    var bytes = [];
    for (i = 0; i < str.length; i += 4) {
        var q = [];
        for (var j = 0; j < 4; j++) {
            code = str.charCodeAt(i + j);
            q.push(code in table ? table[code] : -1);
        }
        bytes.push(((q[0] << 2) & 252) | ((q[1] >> 4) & 3));
        bytes.push(((q[1] << 4) & 240) | ((q[2] >> 2) & 15));
        bytes.push(((q[2] << 6) & 192) | (q[3] & 63));
    }
    return Buffer.from(bytes.slice(0, 24));
}

var PORTAL_PROTOCOL_KEY = (function () {
    var bytes = jdkLaxDecode('568e194f-d170-4369-96e8-4a457f641880');
    if (bytes.toString('hex') !== 'e7af1ed7de1ffddd7bd3fe37ebdffde9ef3fe1ae39edfeb8') {
        throw new Error('Derivación de la clave DCS desincronizada con el análisis.');
    }
    return bytes;
})();

function encryptWithPrependedIV(text) {
    // c3.a.c(): AES-128-CBC, random IV of 16 bytes before the ciphertext.
    var iv = crypto.randomBytes(16);
    var cipher = crypto.createCipheriv('aes-128-cbc', DCS_KEY, iv);
    var data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, data]).toString('base64');
}

function decryptWithPrependedIV(b64) {
    // c3.a.a(); returns '' when the payload is not a valid envelope.
    try {
        var buf = Buffer.from(String(b64 || ''), 'base64');
        if (buf.length <= 16) return '';
        var decipher = crypto.createDecipheriv('aes-128-cbc', DCS_KEY, buf.slice(0, 16));
        return Buffer.concat([decipher.update(buf.slice(16)), decipher.final()]).toString('utf8');
    } catch (e) {
        return '';
    }
}

function md5Hex(text) {
    return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
}

// N1Data / V1Data on a clean install (sn, auth and user fields empty — b3/e.java
// with ac/t.java and ac/g0.java). Field names mirror com/dcs/bean/*.java.
function n1Data() {
    return {
        sn: '',
        pre_code: '',
        auth_version: '',
        apk: 'com.android.msandroid',
        apk_ver: '49920',
        spkg_ver: '2026-10-09 12:18:50_32_12_5.4.32-perf-gda349bfae95e',
        gateway_mac: '',
        reserve1: '02:00:00:00:00:00',
        user_id: '',
        user_identity: ''
    };
}

function v1Data() {
    // Gson omits null fields: open_num = null (ac/g0.java passes null) is absent.
    return {
        entry_type: 'all',
        sn: '',
        code: '',
        auth_version: '',
        approve_code: '',
        apk: 'com.android.msandroid',
        apk_ver: '49920',
        spkg_ver: '2026-10-09 12:18:50_32_12_5.4.32-perf-gda349bfae95e',
        reserve1: '02:00:00:00:00:00',
        type: 1,
        user_id: '',
        user_identity: ''
    };
}

function buildBody(value) {
    return JSON.stringify({ s: encryptWithPrependedIV(JSON.stringify(value)), status: 0 });
}

function isValidHttpHost(host) {
    // Operator hosts always carry at least two labels (verified live); a
    // non-empty TLD keeps 'not-a-url' style strings out.
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host) && host.indexOf('..') < 0;
}

/**
 * Extracts the portal pair from a decoded LogResult (v2/a.java x()). The
 * "group" business list wins over "global" only when it actually carries
 * entries; hosts lose their scheme and are served over HTTPS, the same
 * scheme the APK adds back.
 */
function buildPortalPairFromLogResult(logResult) {
    var group = logResult && logResult.group;
    var global = logResult && logResult.global;
    var businesses = (group && group.length) ? group : global;
    if (!businesses || !businesses.length) return null;
    var portal = null;
    for (var i = 0; i < businesses.length; i++) {
        if (businesses[i] && businesses[i].business_entry === 'portal') {
            portal = businesses[i];
            break;
        }
    }
    if (!portal || !portal.details || !portal.details.length) return null;
    function toOrigin(url) {
        var host = String(url || '');
        // v2.a strips the scheme from DCS URLs; we always re-add https.
        host = host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
        return isValidHttpHost(host) ? 'https://' + host : '';
    }
    var main = toOrigin(portal.details[0] && portal.details[0].url);
    var backup = portal.details[1] ? toOrigin(portal.details[1].url) : '';
    if (!main) return null;
    return { main: main, backup: backup };
}

/**
 * options:
 *   mainOrigin / backupOrigin : fixed bootstrap portals (the "old" pair, which
 *                               is what the APK embeds as portal_main/portal_backup).
 *   enabled (default true)    : when false the resolver always returns the fixed pair.
 *   refreshMs (default 15min) : how long a resolved pair is reused.
 *   failureCooldownMs         : how long to stay on the fixed pair after a
 *                               handshake failure before re-attempting.
 *   logger                    : optional function receiving credential-free events.
 *   send                      : injectable transport for tests
 *                               (origin, method, path, headers, body) -> {status, headers, body: String}.
 */
function createDcsResolver(options) {
    options = options || {};
    var enabled = options.enabled !== false;
    var refreshMs = options.refreshMs || (15 * 60 * 1000);
    var failureCooldownMs = options.failureCooldownMs || (60 * 1000);
    var logger = options.logger;
    var mainOrigin = String(options.mainOrigin || '');
    var backupOrigin = String(options.backupOrigin || '');
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(mainOrigin)) {
        throw new Error('Origen DCS principal inválido: ' + mainOrigin);
    }

    // v2.a s() state: one ETag per kind, from the previous raw log of that kind.
    var n1Etag = '';
    var v1Etag = '';
    var cache = { pair: null, source: 'fixed', updatedAt: 0 };
    var lastFailureAt = 0;
    var inFlight = null;

    function log(entry) {
        if (logger) logger(entry);
    }

    // Default transport: TLS-verified single POST; never caches.
    var sendUpstream = options.send || function (origin, method, path, headers, body) {
        return new Promise(function (resolve) {
            var match = /^https:\/\/([a-z0-9.-]+)(?::(\d+))?$/.exec(origin);
            if (!match) return resolve({ kind: 'network', error: 'bad_origin' });
            var request = https.request({
                host: match[1],
                port: Number(match[2] || 443),
                method: method,
                path: path,
                servername: match[1],
                agent: new https.Agent({ keepAlive: false }),
                timeout: TIMEOUT_MS
            }, function (response) {
                var chunks = [];
                var size = 0;
                var tooBig = false;
                response.on('data', function (chunk) {
                    size += chunk.length;
                    if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
                    else tooBig = true;
                });
                response.on('end', function () {
                    if (tooBig) return resolve({ kind: 'network', error: 'response_too_large' });
                    resolve({ kind: 'response', status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') });
                });
                response.on('error', function () { resolve({ kind: 'network', error: 'response_stream_interrupted' }); });
            });
            request.setTimeout(TIMEOUT_MS, function () {
                request.destroy(new Error('upstream_timeout'));
            });
            request.on('error', function (error) {
                var message = error && error.message ? error.message : String(error);
                resolve({ kind: message === 'upstream_timeout' ? 'timeout' : 'network', error: message });
            });
            request.end(body);
        });
    };

    function callKind(origin, kind, etag) {
        var path = '/' + kind + '/' + encodeURIComponent(pick(FAKE_ONE)) + '/' + encodeURIComponent(pick(FAKE_TWO));
        var payload = buildBody(kind === 'n1' ? n1Data() : v1Data());
        var headers = { etag: String(etag === undefined ? '' : etag) };
        return sendUpstream(origin, 'POST', path, headers, payload);
    }

    // One handshake attempt against one origin; advances both ETags exactly
    // like the v2.a s()-side state: MD5 of the previous PLAIN log text of the
    // same kind (the cached raw envelope is decrypted before hashing).
    function attempt(origin) {
        return callKind(origin, 'n1', n1Etag).then(function (n1Response) {
            if (!n1Response || n1Response.kind !== 'response' || n1Response.status !== 200) {
                return {
                    ok: false,
                    status: n1Response && n1Response.status,
                    error: (n1Response && (n1Response.error || n1Response.status)) || 'no_response'
                };
            }
            var n1Envelope = null;
            try { n1Envelope = JSON.parse(n1Response.body); } catch (e) { /* fall-through */ }
            if (!n1Envelope || !n1Envelope.log) return { ok: false, error: 'invalid_n1_body' };
            var n1Random = decryptWithPrependedIV(n1Envelope.log);
            if (!n1Random) return { ok: false, error: 'invalid_n1_data' };
            // Next N1 uses the MD5 of this plain N1Random JSON (v2.a s() on "n1_log").
            n1Etag = md5Hex(n1Random);
            var randomJson = null;
            try { randomJson = JSON.parse(n1Random); } catch (e) { /* fall-through */ }
            if (!randomJson || !randomJson.random) return { ok: false, error: 'invalid_n1_data' };

            return callKind(origin, 'v1', v1Etag).then(function (v1Response) {
                if (!v1Response || v1Response.kind !== 'response' || v1Response.status !== 200) {
                    return {
                        ok: false,
                        status: v1Response && v1Response.status,
                        error: (v1Response && (v1Response.error || v1Response.status)) || 'no_response'
                    };
                }
                var v1Envelope = null;
                try { v1Envelope = JSON.parse(v1Response.body); } catch (e2) { /* fall-through */ }
                if (!v1Envelope || !v1Envelope.log) return { ok: false, error: 'invalid_v1_body' };
                var logText = decryptWithPrependedIV(v1Envelope.log);
                if (!logText) return { ok: false, error: 'invalid_v1_data' };
                // Next V1 uses the MD5 of this plain LogResult JSON (v2.a s() on "log").
                v1Etag = md5Hex(logText);
                var logResult = null;
                try { logResult = JSON.parse(logText); } catch (e3) { /* fall-through */ }
                var pair = buildPortalPairFromLogResult(logResult);
                if (!pair) return { ok: false, error: 'no_portal_hosts' };
                return { ok: true, pair: pair };
            });
        });
    }

    function fixedPair() {
        return { main: mainOrigin, backup: backupOrigin };
    }

    function resolveFresh() {
        if (!enabled) return Promise.resolve(fixedPair());
        var now = Date.now();
        if (cache.pair && now - cache.updatedAt < refreshMs) {
            return Promise.resolve(cache.pair);
        }
        if (inFlight) return inFlight;
        if (lastFailureAt && now - lastFailureAt < failureCooldownMs) {
            return Promise.resolve(fixedPair());
        }
        inFlight = attempt(mainOrigin)
            .catch(function () { return { ok: false, error: 'handshake_threw' }; })
            .then(function (result) {
                var failed = result && !result.ok;
                // z2.a onErrorResumeNext: the backup retrofit is used for
                // every failure EXCEPT these HTTP statuses.
                var skipBackup = failed && result.status &&
                    NO_BACKUP_STATUSES[result.status] === true;
                var pair = (result && result.ok) ? result.pair : null;
                if (backupOrigin && pair === null && !skipBackup) {
                    // Backup host carries the same DCS contract (z2.a keeps two
                    // retrofits for exactly this reason).
                    return attempt(backupOrigin).catch(function () { return { ok: false, error: 'handshake_threw' }; });
                }
                return result;
            })
            .then(function (result) {
                inFlight = null;
                if (result && result.ok) {
                    cache = { pair: result.pair, source: 'dcs', updatedAt: Date.now() };
                    lastFailureAt = 0;
                    log({ event: 'dcs_resolved', source: 'dcs', main: result.pair.main });
                    return result.pair;
                }
                lastFailureAt = Date.now();
                log({ event: 'dcs_fallback_fixed', source: 'fixed', error: (result && result.error) || 'unknown' });
                return fixedPair();
            });
        return inFlight;
    }

    function resolve() {
        return resolveFresh().then(function (pair) {
            // Flat contract shared with proxy.js options.getPortalHosts:
            // { main, backup, source }.
            return {
                main: pair.main,
                backup: pair.backup && pair.backup !== pair.main ? pair.backup : '',
                source: cache.source
            };
        });
    }

    // Fuerza un handshake nuevo ignorando la caché y el enfriamiento de
    // fallos: lo usa portal-agent.js cuando el host publicado deja de
    // responder o toca revalidar el par.
    function refresh() {
        cache = { pair: cache.pair, source: cache.source, updatedAt: 0 };
        lastFailureAt = 0;
        return resolveFresh().then(function () { return current(); });
    }

    // Último par resuelto disponible sin tocar la red.
    function current() {
        var pair = cache.pair || fixedPair();
        return {
            main: pair.main,
            backup: pair.backup && pair.backup !== pair.main ? pair.backup : '',
            source: cache.pair ? cache.source : 'fixed'
        };
    }

    function stop() {
        // The resolution is lazy (on demand) so there is nothing scheduled to
        // cancel; the hook exists to be future-proof and symmetric with the
        // server shutdown path.
    }

    return {
        resolve: resolve,
        refresh: refresh,
        current: current,
        stop: stop,
        // Test hooks.
        _state: function () {
            return { n1Etag: n1Etag, v1Etag: v1Etag, cache: cache, lastFailureAt: lastFailureAt };
        }
    };
}

module.exports = {
    createDcsResolver: createDcsResolver,
    jdkLaxDecode: jdkLaxDecode,
    buildPortalPairFromLogResult: buildPortalPairFromLogResult,
    FAKE_ONE: FAKE_ONE,
    FAKE_TWO: FAKE_TWO
};
