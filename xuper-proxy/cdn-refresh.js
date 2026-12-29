/**
 * Renovador de CDN de vivo por software (sin VM Android).
 *
 * Reproduce las dos llamadas que la APK 49920 hace al portal para obtener
 * las entradas «live» de getSlbInfo:
 *   1) v8/active     con el bean de identidad del terminal → userId/userToken
 *   2) v15/getSlbInfo con el bean real + los campos que añade el interceptor
 *      zb/b.java (apkVersion, sn, drmId, sdkVer, reserve1, portalCode...).
 *
 * El cuerpo y la respuesta viajan cifrados con el sobre PortalCore
 * (3DES-ECB-PKCS5 → hex de base64), igual que el resto del protocolo legacy.
 *
 * Límites de privacidad y seguridad:
 *   - los tokens CDN, userToken y jwtToken viven SOLO en memoria del proceso;
 *     nunca se escriben a disco ni a los logs (se registran longitudes/estados);
 *   - si la renovación falla se conserva la última respuesta válida y, como
 *     último recurso, la captura de `tools/region-dumped/slb-live.json`;
 *   - el estado expone si el CDN está vigente o caducado, sin secretos.
 *
 * Activable con XUPER_PROXY_CDN_REFRESH=false para volver a la captura fija.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var https = require('https');
var crypto = require('crypto');

// Llave del sobre PortalCore (misma que local-portal.js / protocolo web).
var PROTOCOL_KEY = Buffer.from(
    'db5ddfdb869cff5e1beffe1cd37fdadb4f7fdfcdde69dd5b', 'hex'
);

// Identidad real del terminal (misma que local-portal.js).
var IDENTITY = {
    userId: '987426060',
    portalCode: 'masnew',
    sn: '',
    macAddr: '02:00:00:00:00:00',
    androidId: '92b0ff99f76808b5',
    product: 'sdk_gphone64_arm64',
    model: 'sdk_gphone64_arm64',
    hardwareInfo: 'ranchu',
    cpu: 'arm64-v8a',
    drmId: '0iSGEyv2EqiS/nqI/I3hqdu12irw5Q3/uqrWvRFx9bM=',
    clientExt: 'ed481cc47aef12d0d2b30924cf2ea468'
};

var SYS_VERSION = '2024-12-06 10:43:45_33_13_';
var APP_ID = 'com.android.msandroid';
var APK_HEADER_VER = '49920';   // cabecera apkVer del cliente actual
var APP_VER = '49920';          // versionCode real 4.99.20
var RESERVE1 = '583442714b345572434a4d5769637461545a735936413d3d';
var SNTOKEN_SALT = 'ntFT65w6itH!lHCPw7D=@qnsFC5adD28';
var CLIENT_META_SALT = '213f24ac-14b7-4c03-a209-383ead1b014f';
// Hosts publicados del portal; el DCS sigue mandando y estos solo se prueban
// cuando el par publicado falla.
var DEFAULT_HOSTS = [
    'edastu.udigkkrc.com',
    'brkhzs.udigkkrc.com',
    'mptec.dhkrxuzcy.com',
    'ftmrmy.jdfey0cd.com',
    'fuxok.nguvmqhpk.com',
    'eajmnp.hcgv1dt8.com',
    'hinumz.a878kkoyc.com',
    'krdwvd.swcaw7qx.com',
    'osuhk.m3x8o50te.com',
    'oogoy.f30c96w8.com'
];

var REQUEST_TIMEOUT_MS = 20000;
var DEFAULT_INVALID_TIME = 14400;
var RETRY_FAIL_MS = 5 * 60 * 1000;
var MIN_INTERVAL_MS = 5 * 60 * 1000;
var MAX_INTERVAL_MS = 3 * 60 * 60 * 1000;

function encodeBody(json) {
    var cipher = crypto.createCipheriv('des-ede3', PROTOCOL_KEY, null);
    var encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    var b64 = encrypted.toString('base64');
    var hex = '';
    for (var i = 0; i < b64.length; i++) {
        hex += b64.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return hex;
}

function decodeBody(hexText) {
    var b64 = '';
    var text = String(hexText || '');
    for (var i = 0; i + 1 < text.length; i += 2) {
        b64 += String.fromCharCode(parseInt(text.substr(i, 2), 16));
    }
    var decipher = crypto.createDecipheriv('des-ede3', PROTOCOL_KEY, null);
    return Buffer.concat([
        decipher.update(Buffer.from(b64, 'base64')),
        decipher.final()
    ]).toString('utf8');
}

function hostnameOf(origin) {
    var text = String(origin || '').trim();
    if (!text) return '';
    try {
        var parsed = new URL(text.indexOf('://') >= 0 ? text : 'https://' + text);
        return parsed.hostname ? parsed.hostname.toLowerCase() : '';
    } catch (e) {
        return '';
    }
}

function postJson(host, route, body) {
    return new Promise(function (resolve) {
        var transport = /^https?:\/\//i.test(host) ? https : https;
        var hostname = hostnameOf(host);
        if (!hostname) {
            resolve({ ok: false, error: 'host_invalido' });
            return;
        }
        var request = transport.request({
            host: hostname,
            method: 'POST',
            path: route,
            servername: hostname,
            timeout: REQUEST_TIMEOUT_MS,
            headers: (function () {
                var traceId = crypto.randomUUID ? crypto.randomUUID() :
                    crypto.randomBytes(16).toString('hex');
                return {
                    'Content-Type': 'application/json;charset=utf-8',
                    'Cache-Control': 'no-store',
                    apk: APP_ID,
                    apkVer: APK_HEADER_VER,
                    spkgVer: SYS_VERSION,
                    'X-Request-Trace': traceId,
                    'X-Client-Meta': crypto.createHash('md5')
                        .update(traceId + CLIENT_META_SALT).digest('hex'),
                    'User-Agent': 'okhttp/3.12.12',
                    'Content-Length': Buffer.byteLength(body)
                };
            })()
        }, function (response) {
            var chunks = [];
            response.on('data', function (chunk) { chunks.push(chunk); });
            response.on('end', function () {
                resolve({
                    ok: response.statusCode === 200,
                    status: response.statusCode,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        request.on('timeout', function () {
            request.destroy(new Error('timeout'));
        });
        request.on('error', function (error) {
            resolve({ ok: false, error: (error && (error.code || error.message)) || 'network' });
        });
        request.end(body);
    });
}

function parseEnvelope(body) {
    var outer = null;
    try {
        outer = JSON.parse(body);
    } catch (e) {
        return { returnCode: null, errorMessage: 'respuesta_no_json', data: null };
    }
    var data = null;
    if (outer && outer.data) {
        if (typeof outer.data === 'object') {
            data = outer.data;
        } else {
            try {
                data = JSON.parse(decodeBody(outer.data));
            } catch (e2) {
                data = null;
            }
        }
    }
    return {
        returnCode: outer && outer.returnCode !== undefined ? String(outer.returnCode) : null,
        errorMessage: String((outer && (outer.errorMessage || outer.msg)) || ''),
        data: data
    };
}

function deviceDict(sn) {
    return {
        loginType: '2',
        appLanguage: 'en',
        hardwareInfo: IDENTITY.hardwareInfo,
        model: IDENTITY.model,
        product: IDENTITY.product,
        cpu: IDENTITY.cpu,
        B29: '',
        reserve1: RESERVE1,
        deviceToken: '',
        drmId: IDENTITY.drmId,
        sdkVer: 33,
        apkVersion: APP_VER,
        sysVersion: SYS_VERSION,
        appId: APP_ID,
        sn: String(sn || IDENTITY.sn || '')
    };
}

function deriveSn(snToken, sn) {
    var given = String(sn || '').trim().toLowerCase();
    if (given) return given;
    return crypto.createHash('md5').update(String(snToken || '') + SNTOKEN_SALT).digest('hex');
}

function randomHex(bytes) {
    return crypto.randomBytes(bytes).toString('hex');
}

function randomMac() {
    return crypto.randomBytes(6).toString('hex').replace(/(..)(?=.)/g, '$1:');
}

// v3/snToken: huella del dispositivo + identidad; devuelve { snToken, sn }.
function snTokenBody() {
    return Object.assign({
        board: 'goldfish_arm64',
        brand: 'google',
        cpuAbi: 'arm64-v8a',
        device: 'emu64a',
        diskInfo: '8GB',
        display: 'sdk_gphone64_arm64',
        fingerprint: 'google/sdk_gphone64_arm64/emu64a:14/UE1A.230829.036/11228894:user/release-keys',
        hardware: 'ranchu',
        host: 'abfarm',
        manufacturer: 'Google',
        ramSize: '4GB',
        romSize: '8GB',
        tags: 'release-keys',
        verId: '',
        androidId: randomHex(8),
        cpuId: randomHex(8),
        serialNumber: randomHex(8),
        etheMac: randomMac(),
        gatewayMac: randomMac(),
        wifiMac: randomMac()
    }, deviceDict(''));
}

// v8/active: necesita el snToken y el sn derivados de v3/snToken.
function activeProfile(sn, snToken) {
    return Object.assign(deviceDict(sn), {
        snToken: String(snToken || ''),
        authVersion: '',
        authCode: '',
        preCode: '',
        macAddr: IDENTITY.macAddr,
        reserve1: '',
        openNum: 4,
        channel: 'default',
        matadata: '',
        signdata: ''
    });
}

function slbBean(session) {
    return Object.assign({
        userToken: String((session && session.userToken) || ''),
        userId: String((session && session.userId) || IDENTITY.userId),
        hasPay: String((session && session.hasPay) || '0'),
        userIdentity: String((session && session.userIdentity) || '1'),
        portalCode: IDENTITY.portalCode,
        type: 'merge',
        appVer: APP_VER,
        lang: 'es',
        encMediaSupported: 1,
        liveCodeList: [IDENTITY.portalCode + '_live'],
        appParams: '',
        reserve1: RESERVE1,
        pipFlag: '0'
    }, deviceDict(session && session.sn));
}

function maskUrl(url) {
    // Solo para diagnóstico local: oculta query y hex largos.
    var text = String(url || '');
    var q = text.indexOf('?');
    var base = q >= 0 ? text.slice(0, q) : text;
    if (base.length > 60) base = base.slice(0, 60) + '…';
    return base + (q >= 0 ? '?[query ' + (text.length - q) + ' B]' : '');
}

function normalizeSlb(decoded) {
    var list = decoded && Array.isArray(decoded.cdn_list) ? decoded.cdn_list : [];
    var cdns = [];
    for (var i = 0; i < list.length; i++) {
        var cdn = list[i];
        if (!cdn || typeof cdn !== 'object') continue;
        var mainAddr = String(cdn.main_addr || '').trim();
        if (!mainAddr) continue;
        var urls = Array.isArray(cdn.url_list) ? cdn.url_list : [];
        var outUrls = [];
        for (var u = 0; u < urls.length; u++) {
            var entry = urls[u];
            if (!entry || typeof entry !== 'object') continue;
            var auth = String(entry.url || '').trim();
            if (!auth) continue;
            // Solo entradas con la firma cfl y token real.
            if (!/sign_type=cfl(?:&|$)/i.test(auth) && String(entry.sign_type || '') !== 'cfl') continue;
            if (!/token=[0-9a-fA-F]{16,}/.test(auth)) continue;
            var signType = 'cfl';
            outUrls.push({
                tag: String(entry.tag || 'free'),
                sign_type: signType,
                url: auth
            });
        }
        if (!outUrls.length) continue;
        // Cualquier entrada con url_list cfl válida es CDN de vivo.
        cdns.push({
            tag: 'live',
            buss: 'live',
            enable: 1,
            cdn_type: String(cdn.cdn_type || ''),
            main_addr: mainAddr,
            spare_addr: String(cdn.spare_addr || ''),
            sign_type: 'cfl',
            url_list: outUrls,
            auths: outUrls.map(function (x) { return x.url; })
        });
    }
    var invalidTime = String(decoded && decoded.invalidTime !== undefined
        ? decoded.invalidTime : DEFAULT_INVALID_TIME);
    if (!/^\d+$/.test(invalidTime) || Number(invalidTime) <= 0) invalidTime = String(DEFAULT_INVALID_TIME);
    return { cdn_list: cdns, invalidTime: invalidTime };
}

function expiryFromData(data) {
    var maxExp = 0;
    var list = data && Array.isArray(data.cdn_list) ? data.cdn_list : [];
    for (var i = 0; i < list.length; i++) {
        var urls = Array.isArray(list[i].url_list) ? list[i].url_list : [];
        for (var u = 0; u < urls.length; u++) {
            var m = /[?&]expired=(\d+)/.exec(String(urls[u].url || ''));
            if (m) {
                var v = Number(m[1]);
                if (v > maxExp) maxExp = v;
            }
        }
    }
    return maxExp > 0 ? maxExp * 1000 : 0;
}

function createCdnRefresher(options) {
    options = options || {};
    var logger = options.logger || function () {};
    var getPortalHosts = typeof options.getPortalHosts === 'function' ? options.getPortalHosts : null;
    var fallbackHosts = Array.isArray(options.fallbackHosts) && options.fallbackHosts.length
        ? options.fallbackHosts.slice()
        : DEFAULT_HOSTS.slice();
    var fallbackPath = options.fallbackPath ||
        path.join(__dirname, '..', 'tools', 'region-dumped', 'slb-live.json');
    var intervalOverrideMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 0;

    var currentData = null;
    var meta = {
        source: 'ninguno',
        updatedAt: 0,
        expiresAt: 0,
        invalidTime: DEFAULT_INVALID_TIME,
        lastAttemptAt: 0,
        lastOkAt: 0,
        lastError: '',
        refreshes: 0
    };
    var timer = null;
    var inFlight = null;
    var stopped = false;

    function loadCaptured() {
        try {
            var raw = fs.readFileSync(fallbackPath, 'utf8');
            var parsed = JSON.parse(raw);
            var list = parsed && Array.isArray(parsed.cdn_list) ? parsed.cdn_list : [];
            var cdns = [];
            for (var i = 0; i < list.length; i++) {
                var cdn = list[i];
                if (!cdn || String(cdn.buss || '') !== 'live') continue;
                var auth = Array.isArray(cdn.auths) && cdn.auths.length ? String(cdn.auths[0]) : '';
                if (!auth || !/token=[0-9a-fA-F]{16,}/.test(auth)) continue;
                cdns.push({
                    tag: 'live',
                    buss: 'live',
                    enable: 1,
                    main_addr: String(cdn.main_addr || ''),
                    spare_addr: String(cdn.spare_addr || ''),
                    sign_type: 'cfl',
                    url_list: [{ tag: 'free', sign_type: 'cfl', url: auth }],
                    auths: [auth]
                });
            }
            if (!cdns.length) return false;
            currentData = { cdn_list: cdns, invalidTime: '14400' };
            meta.source = 'capturado';
            meta.updatedAt = Date.parse(parsed.capturado || '') || 0;
            meta.expiresAt = Number(parsed.expired) > 0 ? Number(parsed.expired) * 1000 : expiryFromData(currentData);
            meta.invalidTime = 14400;
            return true;
        } catch (e) {
            return false;
        }
    }

    function hostsForAttempt() {
        var hosts = [];
        if (getPortalHosts) {
            try {
                var resolved = getPortalHosts() || {};
                var main = hostnameOf(resolved.main);
                var backup = hostnameOf(resolved.backup);
                if (main) hosts.push(main);
                if (backup && backup !== main) hosts.push(backup);
            } catch (e) {}
        }
        for (var i = 0; i < fallbackHosts.length; i++) {
            var h = hostnameOf(fallbackHosts[i]);
            if (h && hosts.indexOf(h) < 0) hosts.push(h);
        }
        return hosts;
    }

    function attemptHost(host) {
        meta.lastAttemptAt = Date.now();
        var snBody = encodeBody(JSON.stringify(snTokenBody()));
        return postJson(host, '/api/portalCore/v3/snToken', snBody).then(function (snRes) {
            if (!snRes.ok) {
                return { ok: false, error: 'sntoken_' + (snRes.status || snRes.error || 'fail') };
            }
            var snEnv = parseEnvelope(snRes.body);
            if (String(snEnv.returnCode) !== '0' || !snEnv.data || !snEnv.data.snToken) {
                return {
                    ok: false,
                    error: 'sntoken_rc_' + (snEnv.returnCode || 'null') +
                        (snEnv.errorMessage ? '_' + snEnv.errorMessage : '')
                };
            }
            var sn = deriveSn(snEnv.data.snToken, snEnv.data.sn);
            var activeBody = encodeBody(JSON.stringify(activeProfile(sn, snEnv.data.snToken)));
            return postJson(host, '/api/portalCore/v8/active', activeBody).then(function (activeRes) {
            if (!activeRes.ok) {
                return { ok: false, error: 'active_' + (activeRes.status || activeRes.error || 'fail') };
            }
            var active = parseEnvelope(activeRes.body);
            if (String(active.returnCode) !== '0' || !active.data || !active.data.userToken) {
                return {
                    ok: false,
                    error: 'active_rc_' + (active.returnCode || 'null') + (active.errorMessage ? '_' + active.errorMessage : '')
                };
            }
            var session = active.data;
            session.sn = sn;
            session.snToken = snEnv.data.snToken;
            var slbBody = encodeBody(JSON.stringify(slbBean(session)));
            return postJson(host, '/api/portalCore/v15/getSlbInfo', slbBody).then(function (slbRes) {
                if (!slbRes.ok) {
                    return { ok: false, error: 'slb_' + (slbRes.status || slbRes.error || 'fail') };
                }
                var slb = parseEnvelope(slbRes.body);
                if (slb.returnCode !== '0' || !slb.data) {
                    return {
                        ok: false,
                        error: 'slb_rc_' + (slb.returnCode || 'null') + (slb.errorMessage ? '_' + slb.errorMessage : '')
                    };
                }
                if (slb.data.error_code !== undefined && String(slb.data.error_code) !== '0') {
                    return { ok: false, error: 'slb_error_' + String(slb.data.error_code) };
                }
                var normalized = normalizeSlb(slb.data);
                if (!normalized.cdn_list.length) {
                    return { ok: false, error: 'slb_sin_cdn_live' };
                }
                return { ok: true, data: normalized };
            });
            });
        });
    }

    function refreshOnce() {
        if (inFlight) return inFlight;
        inFlight = (function () {
            var hosts = hostsForAttempt();
            var idx = 0;
            var lastError = 'sin_host';
            function next() {
                if (idx >= hosts.length) {
                    return Promise.resolve({ ok: false, error: lastError });
                }
                var host = hosts[idx++];
                return attemptHost(host).then(function (result) {
                    if (result.ok) return result;
                    lastError = result.error;
                    return next();
                });
            }
            return next().then(function (result) {
                meta.lastAttemptAt = Date.now();
                if (result.ok) {
                    var now = Date.now();
                    currentData = result.data;
                    meta.source = 'portal';
                    meta.updatedAt = now;
                    meta.lastOkAt = now;
                    meta.invalidTime = Number(result.data.invalidTime) || DEFAULT_INVALID_TIME;
                    meta.expiresAt = expiryFromData(result.data) ||
                        now + meta.invalidTime * 1000;
                    meta.lastError = '';
                    meta.refreshes += 1;
                    var mins = Math.max(0, Math.round((meta.expiresAt - now) / 60000));
                    logger('[cdn-refresh] CDN renovado: ' + currentData.cdn_list.length +
                        ' entrada(s), caduca en ~' + mins + ' min');
                } else {
                    meta.lastError = result.error;
                    logger('[cdn-refresh] renovación fallida (' + result.error + '); se conserva ' +
                        (currentData ? 'la última CDN (' + meta.source + ')' : 'sin CDN'));
                }
                inFlight = null;
                return result;
            });
        })();
        return inFlight;
    }

    function nextDelayMs() {
        if (intervalOverrideMs > 0) return intervalOverrideMs;
        var base = 0;
        if (currentData && meta.updatedAt) {
            // Renovar a la mitad del TTL del portal (invalidTime/2 = ~2 h).
            base = (meta.invalidTime * 1000) / 2;
        }
        if (!(base > 0)) base = 2 * 60 * 60 * 1000;
        base = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, base));
        var jitter = Math.floor((Math.random() - 0.5) * 2 * 60 * 1000);
        return Math.max(MIN_INTERVAL_MS, base + jitter);
    }

    function schedule(delayMs) {
        if (stopped) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
            timer = null;
            refreshOnce().then(function () {
                schedule(nextDelayMs());
            }, function () {
                schedule(RETRY_FAIL_MS);
            });
        }, delayMs);
        if (timer.unref) timer.unref();
    }

    function init() {
        if (!loadCaptured()) {
            meta.source = 'ninguno';
        }
        var now = Date.now();
        var expired = !currentData || !meta.expiresAt || meta.expiresAt <= now + 60 * 1000;
        // Primera renovación inmediata si no hay CDN vigente.
        schedule(expired ? 50 : nextDelayMs());
        return meta;
    }

    function stop() {
        stopped = true;
        if (timer) { clearTimeout(timer); timer = null; }
    }

    function status() {
        var now = Date.now();
        var remaining = meta.expiresAt ? Math.max(0, meta.expiresAt - now) : 0;
        return {
            source: meta.source,
            active: currentData ? currentData.cdn_list.length : 0,
            valid: !!currentData && remaining > 0,
            remainingSeconds: Math.round(remaining / 1000),
            expiresAt: meta.expiresAt,
            invalidTime: meta.invalidTime,
            updatedAt: meta.updatedAt,
            lastAttemptAt: meta.lastAttemptAt,
            lastError: meta.lastError,
            refreshes: meta.refreshes
        };
    }

    return {
        init: init,
        refresh: refreshOnce,
        stop: stop,
        getData: function () { return currentData; },
        status: status
    };
}

module.exports = {
    createCdnRefresher: createCdnRefresher,
    normalizeSlb: normalizeSlb,
    // Piezas reutilizadas por vod-catalog.js (mismo sobre y misma identidad).
    encodeBody: encodeBody,
    decodeBody: decodeBody,
    activeProfile: activeProfile,
    snTokenBody: snTokenBody,
    deriveSn: deriveSn,
    deviceDict: deviceDict,
    postJson: postJson,
    parseEnvelope: parseEnvelope,
    hostnameOf: hostnameOf,
    IDENTITY: IDENTITY,
    SYS_VERSION: SYS_VERSION,
    APP_ID: APP_ID,
    APK_HEADER_VER: APK_HEADER_VER,
    APP_VER: APP_VER,
    RESERVE1: RESERVE1,
    DEFAULT_HOSTS: DEFAULT_HOSTS
};

// Diagnóstico manual: `node cdn-refresh.js --once` (sin persistir nada).
if (require.main === module) {
    var once = createCdnRefresher({
        logger: function (line) { process.stdout.write(line + '\n'); }
    });
    once.refresh().then(function (result) {
        var s = once.status();
        process.stdout.write('estado: fuente=' + s.source + ' entradas=' + s.active +
            ' valido=' + s.valid + ' restante=' + s.remainingSeconds + 's' +
            ' error=' + (s.lastError || 'ninguno') + '\n');
        var data = once.getData();
        if (data && process.argv.indexOf('--detalle') >= 0) {
            for (var i = 0; i < data.cdn_list.length; i++) {
                var c = data.cdn_list[i];
                process.stdout.write('  cdn#' + i + ' main=' + maskUrl(c.main_addr) +
                    ' spare=' + maskUrl(c.spare_addr) + ' urls=' + c.url_list.length + '\n');
            }
        }
        process.exit(result && result.ok ? 0 : 1);
    });
}
