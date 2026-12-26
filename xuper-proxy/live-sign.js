/**
 * Firma por petición de los segmentos de una señal en vivo (Xuper Web).
 *
 * Puerto a Node del esquema que demuestra el cliente de referencia de la
 * comunidad (Apache-2.0, kino-plugin-xuper) y que replica el LiveHlsProxy
 * nativo de la APK (Content-Auth + Content-License + UA Ranger). Frente al
 * MD5 demanual solo cambia dos cosas: la agenda de índices de la ronda 1 y
 * cuatro constantes K (pasos 42, 45, 54, 62).
 *
 * Escrito a mano (no Math.sin): una libm a 1 ulp del límite rompería en
 * silencio cada firma. live-stream.js es el único consumidor.
 */
'use strict';

// Constantes K con los cuatro valores ajustados marcados en línea.
var K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd46f3085, 0x04881d05, // [42] ajustada: estándar d4ef3085
    0xd9d4d039, 0xe6bd99e5, 0x1fa27cf8, 0xc4ac5665, // [45] ajustada: estándar e6db99e5
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffecc47d, 0x85845dd1, // [54] ajustada: estándar ffeff47d
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2da7d2bb, 0xeb86d391, // [62] ajustada: estándar 2ad7d2bb
];

var S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

// Ronda 1: agenda de índices de mensaje retocada (8..15 antes que 0..7).
var ROUND1 = [10, 11, 12, 13, 14, 15, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5];
var G = [];
for (var gi = 0; gi < 64; gi++) {
    G.push(gi < 16 ? ROUND1[gi]
        : gi < 32 ? (5 * gi + 1) % 16
        : gi < 48 ? (3 * gi + 5) % 16
        : (7 * gi) % 16);
}

// El mensaje firmado termina con este salt de bytes crudos (no texto):
// "salt3333=4" seguido de 11 bytes no ASCII.
var SALT = [
    0x73, 0x61, 0x6c, 0x74, 0x33, 0x33, 0x33, 0x33, 0x3d, 0x34,
    0x98, 0x0d, 0x0a, 0x15, 0x32, 0xc9, 0xc3, 0x82, 0x17, 0x08, 0xc0
];

function rotl32(x, n) {
    return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function compress(state, block, off) {
    var m = new Array(16);
    for (var j = 0; j < 16; j++) {
        var p = off + j * 4;
        m[j] = (block[p] | (block[p + 1] << 8) | (block[p + 2] << 16) | (block[p + 3] << 24)) >>> 0;
    }
    var a = state[0], b = state[1], c = state[2], d = state[3];
    for (var i = 0; i < 64; i++) {
        var f;
        if (i < 16) f = (b & c) | (~b & d);
        else if (i < 32) f = (d & b) | (~d & c);
        else if (i < 48) f = b ^ c ^ d;
        else f = c ^ (b | ~d);
        var sum = (f + a + K[i] + m[G[i]]) >>> 0;
        a = d; d = c; c = b;
        b = (b + rotl32(sum, S[i])) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
}

function digestHex(bytes) {
    var state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    var len = bytes.length;
    var padLen = ((56 - ((len + 1) % 64)) + 64) % 64;
    var total = Buffer.alloc(len + 1 + padLen + 8);
    for (var i = 0; i < len; i++) total[i] = bytes[i];
    total[len] = 0x80;
    // Longitud en bits, 64 bits little-endian (bajo y alto).
    var low = (len % 0x20000000) * 8;
    var high = Math.floor(len / 0x20000000);
    var base = len + 1 + padLen;
    for (var lo = 0; lo < 4; lo++) total[base + lo] = (low >>> (8 * lo)) & 0xff;
    for (var hi = 0; hi < 4; hi++) total[base + 4 + hi] = (high >>> (8 * hi)) & 0xff;
    for (var off = 0; off < total.length; off += 64) compress(state, total, off);
    var out = '';
    for (var w = 0; w < state.length; w++) {
        for (var b = 0; b < 4; b++) {
            var byte = (state[w] >>> (8 * b)) & 0xff;
            out += byte.toString(16).length === 1 ? '0' + byte.toString(16) : byte.toString(16);
        }
    }
    return out;
}

/**
 * sign_o3: firma del par (token, momento) que el Content-Auth entrega en claro.
 * El mensaje firmado: "token=<t>&sign2_method=sign_o3&instance=0&start_moment=<m>" + SALT.
 */
function signO3(token, startMomentMs) {
    var head = Buffer.from(
        'token=' + String(token) +
        '&sign2_method=sign_o3&instance=0&start_moment=' + String(startMomentMs),
        'utf8'
    );
    var msg = Buffer.alloc(head.length + SALT.length);
    head.copy(msg, 0);
    for (var i = 0; i < SALT.length; i++) msg[head.length + i] = SALT[i];
    return digestHex(msg);
}

// `token=<32 hex>` dentro de un authBase (ChannelCdn.token nativo).
var TOKEN_RE = /token=([0-9A-Fa-f]{32})/;
var HEX32 = /^[0-9A-Fa-f]{32}$/;

function tokenOf(authBase) {
    var m = TOKEN_RE.exec(typeof authBase === 'string' ? authBase : '');
    return m ? m[1] : '';
}

// Host[:puerto] en minúsculas;el puerto por defecto de http se cae.
function normalizeAuthority(authority) {
    return String(authority || '').toLowerCase().replace(/:80$/, '');
}

/** El host de una URL absoluta («esquema://host[:puerto](...)»), en minúsculas, sin puerto :80. */
function authorityOf(url) {
    var m = /^[A-Za-z][A-Za-z0-9+.\-]*:\/\/([^/?#]*)/.exec(String(url || ''));
    if (!m) return '';
    var authority = m[1];
    var at = authority.lastIndexOf('@');
    return normalizeAuthority(at >= 0 ? authority.slice(at + 1) : authority);
}

// Literal del portal que el CDN espera en CABECERAS (mismo juego que la APK):
// UA/APP/APP_VERSION del LiveHlsProxy y el X-Buffer fijo.
var LIVE_HEADERS = {
    'User-Agent': 'Ranger/4.9.4-17294ac0',
    'App': 'com.android.msandroid',
    'App-Version': '49902',
    'X-Buffer': '0'
};

/**
 * Cabeceras de una petición CDN dentro de una sesión en vivo:
 * ({license, cdns:[{host, authBase}]}, hoyMs) — el CDN elegido es el del host
 * de la propia URL; uno que no esté en la lista firma con el primero (la APK
 * firma con su CDN activa). Token y host del MISMO par: cruzarlos es un 401.
 */
function signedHeaders(context, nowMs) {
    var license = context && typeof context.license === 'string' ? context.license : '';
    var cdns = Array.isArray(context.cdns) ? context.cdns : [];
    if (!license || cdns.length === 0) return null;
    var want = authorityOf(String(context.url || ''));
    var cdn = cdns[0];
    for (var i = 0; i < cdns.length; i++) {
        if (normalizeAuthority(cdns[i].host) === want) { cdn = cdns[i]; break; }
    }
    var token = cdn && typeof cdn.token === 'string' && HEX32.test(cdn.token)
        ? cdn.token : tokenOf(cdn && cdn.authBase);
    if (!token) return null;
    var moment = Math.trunc(nowMs);
    var auth = String(cdn.authBase) +
        '&sign2_method=sign_o3&instance=0&start_moment=' + moment +
        '&sign2=' + signO3(token, moment);
    var headers = { 'Content-Auth': auth, 'Content-License': license };
    for (var key in LIVE_HEADERS) {
        if (Object.prototype.hasOwnProperty.call(LIVE_HEADERS, key)) headers[key] = LIVE_HEADERS[key];
    }
    return headers;
}

module.exports = {
    signO3: signO3,
    digestHex: digestHex,
    tokenOf: tokenOf,
    authorityOf: authorityOf,
    normalizeAuthority: normalizeAuthority,
    signedHeaders: signedHeaders,
    LIVE_HEADERS: LIVE_HEADERS
};
