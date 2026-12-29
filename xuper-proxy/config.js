/**
 * Configuration for the Xuper Web PortalCore proxy.
 *
 * The proxy is a closed backend: it forwards requests to exactly the two
 * recovered portals. The client never provides an upstream URL; the operator
 * may only change these values on the server process (environment), never
 * from the browser.
 */
'use strict';

// Los dos hosts obligatorios por defecto son el par LEGACY que el operador
// sirve hoy (generación 4.34.4: llave e7af…, apkVer 43404 → config/get
// responde {"code":200,"msg":"请求成功"} verificado en vivo 13/11/2026). El
// par embebido del build 49920 (fuxok/mptec) conserva su procedencia de
// análisis para cuando su servicio nuevo esté activo. Ningún otro origen es
// contactado por este backend.
var DEFAULT_PORTALS = {
    main: 'https://eajmnp.hcgv1dt8.com',
    backup: 'https://krdwvd.swcaw7qx.com'
};

// Exact PortalCore routes the new build can use: the full 91-route table
// recovered from the com.android.mgstv 49920 resources (tools/
// portal-routes-new.txt). The authentication contract (terminalAuth, v8/active,
// v8/login, v3/snToken, config/get) is included; routes the frontend does not
// call yet stay allowlisted so the proxy mirrors the APK's exact surface.
// Parity tests in xuper-proxy/tests assert the frontend routes are a subset
// of this list and that the list has no duplicates.
var KNOWN_ROUTES = [
    '/api/portalCore/addSubscribe',
    '/api/portalCore/apkQueryCoupon',
    '/api/portalCore/apkReceiveCoupon',
    '/api/portalCore/bindEmailGiftDays',
    '/api/portalCore/bindPhone',
    '/api/portalCore/blSearchByContent',
    '/api/portalCore/blSearchByName',
    '/api/portalCore/changeBindPhone',
    '/api/portalCore/checkForceBind',
    '/api/portalCore/checkVerifiCode',
    '/api/portalCore/config/get',
    '/api/portalCore/delFavorite',
    '/api/portalCore/delSubscribe',
    '/api/portalCore/device',
    '/api/portalCore/device/updateOrInsert',
    '/api/portalCore/emailResetPassNotice',
    '/api/portalCore/epg/v2/getAllMatch',
    '/api/portalCore/epg/v2/getLineUps',
    '/api/portalCore/epg/v2/getMatchDetail',
    '/api/portalCore/epg/v2/getScoreboard',
    '/api/portalCore/epg/v2/getShelveMatch',
    '/api/portalCore/epg/v2/getTeamEvent',
    '/api/portalCore/epg/v3/getFootballMatch',
    '/api/portalCore/epg/v4/getNearestMatch',
    '/api/portalCore/epg/v5/getNearestMatch',
    '/api/portalCore/feedback/getCustomerService',
    '/api/portalCore/feedback/userFeedBack',
    '/api/portalCore/getAllbackProgram',
    '/api/portalCore/getAreaCode',
    '/api/portalCore/getBaseTime',
    '/api/portalCore/getEmailSuffix',
    '/api/portalCore/getExchangeOrderInfo',
    '/api/portalCore/getFavorite',
    '/api/portalCore/getHome',
    '/api/portalCore/getItemByPerson',
    '/api/portalCore/getNextColumns',
    '/api/portalCore/getPerson',
    '/api/portalCore/getPropertiesInfo',
    '/api/portalCore/getRecommendColumnContents',
    '/api/portalCore/getSubscribe',
    '/api/portalCore/getVerifiCode',
    '/api/portalCore/liveSearchByName',
    '/api/portalCore/package/getOrderInfo',
    '/api/portalCore/package/getPackageCustomization',
    '/api/portalCore/pwdCheck',
    '/api/portalCore/qr/allowLogin',
    '/api/portalCore/qr/token',
    '/api/portalCore/register',
    '/api/portalCore/searchResourceOrPerson',
    '/api/portalCore/setPassword',
    '/api/portalCore/terminalAuth',
    '/api/portalCore/unBindEmail',
    '/api/portalCore/updateBindEmailOrPwd',
    '/api/portalCore/v10/startPlayVOD',
    '/api/portalCore/v14/getSlbInfo',
    '/api/portalCore/v15/getSlbInfo',
    '/api/portalCore/v2/addFavorite',
    '/api/portalCore/v2/bindEmail',
    '/api/portalCore/v2/changeBindEmail',
    '/api/portalCore/v2/delFavorite',
    '/api/portalCore/v2/delSubscribe',
    '/api/portalCore/v2/getFree',
    '/api/portalCore/v2/getInviteCode',
    '/api/portalCore/v2/sendEmailVerifyCode',
    '/api/portalCore/v2/unBind',
    '/api/portalCore/v2/updateRestrictedStatus',
    '/api/portalCore/v2/validateVerifyCode',
    '/api/portalCore/v3/filterByContent',
    '/api/portalCore/v3/filterGenre',
    '/api/portalCore/v3/getColumnContents',
    '/api/portalCore/v3/getColumnRecommendResource',
    '/api/portalCore/v3/getProgram',
    '/api/portalCore/v3/getRecommends',
    '/api/portalCore/v3/getShelveData',
    '/api/portalCore/v3/searchByContent',
    '/api/portalCore/v3/searchByName',
    '/api/portalCore/v3/snToken',
    '/api/portalCore/v4/getItemData',
    '/api/portalCore/v4/resetPwd',
    '/api/portalCore/v4/startPlayLive',
    '/api/portalCore/v5/exchange',
    '/api/portalCore/v5/heartbeat',
    '/api/portalCore/v5/loginOut',
    '/api/portalCore/v5/qr/getResult',
    '/api/portalCore/v5/startPlayLive',
    '/api/portalCore/v6/getLiveData',
    '/api/portalCore/v6/startPlayBTV',
    '/api/portalCore/v7/getLiveData',
    '/api/portalCore/v8/active',
    '/api/portalCore/v8/login',
    '/api/portalCore/v9/getAuthInfo'
];

// Request headers the proxy may forward upstream. Anything else (including
// cookies and identity- or credential-bearing headers the app never sends)
// is dropped.
var FORWARDED_REQUEST_HEADERS = [
    'content-type',
    'cache-control',
    'apk',
    'apkver',
    'processresult',
    'needencrypt',
    'spkgver',
    'x-forwarded-for',
    'x-real-ip'
];

// Upstream response headers relayed to the browser. Only content metadata:
// nothing that could leak portal-internal state.
var FORWARDED_RESPONSE_HEADERS = ['content-type'];

var DEFAULTS = {
    port: 8787,
    bindAddress: '0.0.0.0',
    staticRoot: null,              // resolved by server.js to ../xuper-web
    portals: DEFAULT_PORTALS,
    knownRoutes: KNOWN_ROUTES,
    forwardedRequestHeaders: FORWARDED_REQUEST_HEADERS,
    forwardedResponseHeaders: FORWARDED_RESPONSE_HEADERS,
    requestBodyLimitBytes: 256 * 1024,
    responseBodyLimitBytes: 4 * 1024 * 1024,
    upstreamConnectTimeoutMs: 10000,
    upstreamTimeoutMs: 25000,      // mirrors the client's XHR timeout
    // Resolución DCS (lado servidor). El handshake N1/V1 en vivo entrega el
    // par legacy (eajmnp/krdwvd) a la identidad de boot limpio — verificado
    // en producción (dcs_resolved fuente=dcs). Como ese mismo par es el
    // objetivo por defecto, el handshake queda activado por defecto; los
    // operadores pueden desactivarlo con XUPER_PROXY_DCS_ENABLED=false.
    dcsEnabled: true,
    // El par DCS se revalida cada 3 min: si Xuper muda de servidores el
    // addon los adopta solo, sin reiniciar (portal-agent.js).
    dcsRefreshMs: 3 * 60 * 1000
};

function parseBooleanEnv(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    return !(String(value).trim().toLowerCase() === 'false' || String(value).trim() === '0');
}

function loadFromEnvironment(env) {
    env = env || process.env;
    var config = {
        port: Number(env.XUPER_PROXY_PORT || DEFAULTS.port),
        bindAddress: env.XUPER_PROXY_BIND || DEFAULTS.bindAddress,
        staticRoot: env.XUPER_PROXY_STATIC_ROOT || DEFAULTS.staticRoot,
        portals: {
            main: env.XUPER_PROXY_PORTAL_MAIN || DEFAULTS.portals.main,
            backup: env.XUPER_PROXY_PORTAL_BACKUP || DEFAULTS.portals.backup
        },
        knownRoutes: DEFAULTS.knownRoutes.slice(),
        forwardedRequestHeaders: DEFAULTS.forwardedRequestHeaders.slice(),
        forwardedResponseHeaders: DEFAULTS.forwardedResponseHeaders.slice(),
        requestBodyLimitBytes: Number(
            env.XUPER_PROXY_REQUEST_BODY_LIMIT || DEFAULTS.requestBodyLimitBytes
        ),
        responseBodyLimitBytes: Number(
            env.XUPER_PROXY_RESPONSE_BODY_LIMIT || DEFAULTS.responseBodyLimitBytes
        ),
        upstreamConnectTimeoutMs: DEFAULTS.upstreamConnectTimeoutMs,
        upstreamTimeoutMs: Number(env.XUPER_PROXY_UPSTREAM_TIMEOUT || DEFAULTS.upstreamTimeoutMs),
        dcsEnabled: parseBooleanEnv(env.XUPER_PROXY_DCS_ENABLED, DEFAULTS.dcsEnabled),
        dcsRefreshMs: Number(env.XUPER_PROXY_DCS_REFRESH_MS || DEFAULTS.dcsRefreshMs)
    };
    validate(config);
    return config;
}

function validate(config, options) {
    options = options || {};
    ['main', 'backup'].forEach(function (side) {
        var url = config.portals[side];
        if (url === '' && side === 'backup') return; // backup optional until assigned
        var valid = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(url || '');
        if (!valid && options.allowHttpLoopback === true) {
            valid = /^http:\/\/127\.0\.0\.1:\d+$/.test(url || '');
        }
        if (!valid) {
            throw new Error(
                'Config de proxy inválida: portals.' + side +
                ' debe ser un origen HTTPS exacto. Valor recibido: ' + url
            );
        }
    });
    if (!config.knownRoutes || !config.knownRoutes.length) {
        throw new Error('Config de proxy inválida: knownRoutes está vacío.');
    }
    if (!config.requestBodyLimitBytes || config.requestBodyLimitBytes < 1) {
        throw new Error('Config de proxy inválida: requestBodyLimitBytes.');
    }
    if (!config.responseBodyLimitBytes || config.responseBodyLimitBytes < 1) {
        throw new Error('Config de proxy inválida: responseBodyLimitBytes.');
    }
    if (config.dcsRefreshMs === undefined || config.dcsRefreshMs === null ||
        config.dcsRefreshMs < 1000) {
        throw new Error('Config de proxy inválida: dcsRefreshMs debe ser >= 1000 ms.');
    }
    return config;
}

module.exports = {
    DEFAULTS: DEFAULTS,
    KNOWN_ROUTES: KNOWN_ROUTES,
    loadFromEnvironment: loadFromEnvironment,
    validate: validate
};
