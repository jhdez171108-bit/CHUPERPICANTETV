/**
 * Xuper Web backend: same-origin static hosting + closed PortalCore proxy.
 *
 *   Chromium (Xuper Web)
 *        |
 *        |  same-origin HTTP (no cross-origin calls at all)
 *        v
 *   node xuper-proxy/server.js
 *        |
 *        +---> (DCS N1/V1 handshake -> current operator portals)
 *        +---> Portal principal  https://fuxok.nguvmqhpk.com   (fallback fijo)
 *        +---> Portal respaldo   https://mptec.dhkrxuzcy.com   (fallback fijo)
 *
 * Start:            node xuper-proxy/server.js
 * Ports & options:  see xuper-proxy/README.md (env variables)
 */
'use strict';

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');

var backendConfig = require('./config');
var proxyModule = require('./proxy');
var dcsResolverModule = require('./dcs-resolver');
var liveStreamModule = require('./live-stream');
var vodStreamModule = require('./vod-stream');
var streamCors = require('./stream-cors');
var localPortalModule = require('./local-portal');
var cdnRefreshModule = require('./cdn-refresh');
var vodCatalogModule = require('./vod-catalog');
var liveLicenseModule = require('./live-license');
var vodPlayModule = require('./vod-play');
var imageCacheModule = require('./image-cache');
var portalAgentModule = require('./portal-agent');

var config = backendConfig.loadFromEnvironment(process.env);
config.staticRoot = path.resolve(
    config.staticRoot || path.join(__dirname, '..', 'xuper-web')
);

var STATIC_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.otf': 'font/otf',
    '.xml': 'application/xml; charset=utf-8',
    '.json': 'application/json; charset=utf-8'
};

// Server-side DCS domain resolution: the same N1/V1 handshake the real APK
// runs at boot, used to relay PortalCore traffic to the operator's CURRENT
// portals. If the handshake fails the resolver falls back to the fixed pair
// below, so the proxy chain stays identical to the pre-DCS behaviour.
var dcsResolver = config.dcsEnabled
    ? dcsResolverModule.createDcsResolver({
        mainOrigin: config.portals.main,
        backupOrigin: config.portals.backup || '',
        enabled: config.dcsEnabled,
        refreshMs: config.dcsRefreshMs,
        logger: function (entry) {
            // Credential-free: source and resolved origin label only.
            process.stdout.write('[dcs] ' + entry.event +
                ' fuente=' + entry.source +
                (entry.main ? ' principal=' + entry.main : '') +
                (entry.error ? ' error=' + entry.error : '') + '\n');
        }
    })
    : null;

// Snapshot de hosts de portal compartido por todos los módulos (vivo, VOD,
// catálogo y CDN). Lo mantiene al día portal-agent.js: refresco DCS periódico
// + sondeo del host publicado. Los módulos lo leen de forma síncrona y nunca
// hacen su propio handshake.
var portalHosts = {
    main: config.portals.main,
    backup: config.portals.backup || '',
    source: 'fixed'
};
function getPortalHosts() { return portalHosts; }

var portalAgent = null;
if (dcsResolver) {
    portalAgent = portalAgentModule.createPortalAgent({
        refresh: function () { return dcsResolver.refresh(); },
        current: function () { return dcsResolver.current(); },
        snapshot: portalHosts,
        refreshMs: config.dcsRefreshMs,
        probeMs: 30000,
        httpProbeMs: 60000,
        logger: function (line) { process.stdout.write(line + '\n'); }
    });
    portalAgent.start();
}

var proxy = proxyModule.createPortalCoreProxy(config, function (entry) {
    // An intentionally minimal, credential-free access log: route, upstream
    // slot, chain source, HTTP status, duration and size. Bodies and header
    // values never reach this function; chain markers carry no extras.
    var line = '[portalcore] ' + entry.route;
    if (entry.portal) line += ' via ' + entry.portal;
    line += ' (' + (entry.source || 'fixed') + ')';
    if (entry.status !== undefined) line += ' status=' + entry.status;
    if (entry.ms !== undefined) line += ' ms=' + entry.ms;
    if (entry.bytes !== undefined) line += ' bytes=' + entry.bytes;
    if (entry.error) line += ' error=' + entry.error;
    process.stdout.write(line + '\n');
    // El portal no contestó (status 0 = red o tiempo agotado): el agente lo
    // cuenta y, si se repite, rehace el DCS para enganchar el servidor nuevo.
    if (portalAgent && entry.status === 0) {
        portalAgent.noteFailure('peticiones al portal sin respuesta');
    }
}, {
    // The proxy asks the server for the attempt chain on every request; the
    // resolver caches internally, so DCS freshness is bounded by its TTL.
    getPortalHosts: dcsResolver ? getPortalHosts : null
});

// Capa de datos locales: sirve sesión + catálogo TV real capturado del APK
// 49920 cuando el protocolo directo ya no recibe catálogo (la generación
// legacy responde data:null y la nueva exige cookies d/s + form-urlencoded).
// Se resuelve ANTES del relay; las rutas no cubiertas siguen al portal.
// XUPER_PROXY_LOCAL_PORTAL=false devuelve el comportamiento de relay puro.
function parseFlag(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    var text = String(value).trim().toLowerCase();
    return !(text === 'false' || text === '0' || text === 'no' || text === 'off');
}

var localPortalEnabled = parseFlag(process.env.XUPER_PROXY_LOCAL_PORTAL, true);

// Renovador del CDN de vivo por software: repite v8/active + v15/getSlbInfo
// con la identidad del terminal cada ~2 h (invalidTime/2) y mantiene las
// entradas SOLO en memoria. Si falla, se conserva la última válida o la
// captura de disco. XUPER_PROXY_CDN_REFRESH=false lo desactiva.
var cdnRefresher = null;
if (localPortalEnabled && parseFlag(process.env.XUPER_PROXY_CDN_REFRESH, true)) {
    cdnRefresher = cdnRefreshModule.createCdnRefresher({
        getPortalHosts: dcsResolver ? getPortalHosts : null,
        logger: function (line) {
            process.stdout.write(line + '\n');
        }
    });
    cdnRefresher.init();
}

// Catálogo VOD actualizado desde el portal por software (misma identidad y
// sobre que cdn-refresh.js): pide getNextColumns de cada pestaña, paginas de
// v3/getShelveData y v4/getItemData con TTL en memoria. Si falla, local-portal
// conserva la captura de disk `tools/region-dumped/vod-catalogo.json`.
// XUPER_PROXY_VOD_REFRESH=false lo desactiva y sirve solo la captura local.
var vodCatalog = null;
if (localPortalEnabled && parseFlag(process.env.XUPER_PROXY_VOD_REFRESH, true)) {
    vodCatalog = vodCatalogModule.createVodCatalog({
        getPortalHosts: dcsResolver ? getPortalHosts : null,
        logger: function (line) {
            process.stdout.write(line + '\n');
        }
    });
    vodCatalog.init();
}

// Licencias y catálogo de TV en vivo renovados por software: v8/active
// (sesión en memoria) + v6/getLiveData (catálogo completo con licencias
// vigentes) y v4/startPlayLive (señal fresca del canal pedido). Si el portal
// falla, local-portal conserva la captura estática `catalogo-live-clean.json`.
// XUPER_PROXY_LIVE_REFRESH=false lo desactiva y sirve solo la captura local.
var liveLicense = null;
if (localPortalEnabled && parseFlag(process.env.XUPER_PROXY_LIVE_REFRESH, true)) {
    liveLicense = liveLicenseModule.createLiveLicense({
        getPortalHosts: dcsResolver ? getPortalHosts : null,
        logger: function (line) {
            process.stdout.write(line + '\n');
        }
    });
    liveLicense.init();
}

// Reproducción VOD renovada por software: v8/active (sesión en memoria) +
// v10/startPlayVOD (pistas y licencias por título/episodio) + v14/getSlbInfo
// (CDN «vod» con su Content-Auth). Si falla, local-portal responde el error
// real sin inventar licencias; si está desactivado, las fichas quedan en modo
// solo catálogo. XUPER_PROXY_VOD_PLAY_REFRESH=false lo desactiva.
var vodPlay = null;
if (localPortalEnabled && parseFlag(process.env.XUPER_PROXY_VOD_PLAY_REFRESH, true)) {
    vodPlay = vodPlayModule.createVodPlay({
        getPortalHosts: dcsResolver ? getPortalHosts : null,
        logger: function (line) {
            process.stdout.write(line + '\n');
        }
    });
    vodPlay.init();
}

// Miniaturas de portadas del portal en el mismo origen (/xuper/image): los
// pósters reales son PNG de 1920×1080 de 2–5 MiB y el CDN no permite resize.
// Este backend los descarga una vez, recorta/recodifica a JPEG y los cachea.
// XUPER_PROXY_IMAGES=false desactiva la ruta y el front usa la URL original.
var imageCache = parseFlag(process.env.XUPER_PROXY_IMAGES, true)
    ? imageCacheModule.createImageCache({
        cacheDir: process.env.XUPER_PROXY_IMAGE_CACHE_DIR || undefined,
        mirrors: process.env.XUPER_PROXY_IMAGE_MIRRORS !== undefined
            ? String(process.env.XUPER_PROXY_IMAGE_MIRRORS).split(',')
            : undefined,
        logger: function (line) {
            process.stdout.write(line + '\n');
        }
    })
    : null;

var localPortal = localPortalEnabled
    ? localPortalModule.createLocalPortal({
        logger: function (line) {
            process.stdout.write(line + '\n');
        },
        cdnRefresher: cdnRefresher,
        vodCatalog: vodCatalog,
        liveLicense: liveLicense,
        vodPlay: vodPlay
    })
    : null;

function serveStatic(req, res) {
    var urlPath = String(req.url || '/').split('?')[0];
    if (urlPath === '/') urlPath = '/index.html';
    var decoded;
    try {
        decoded = decodeURIComponent(urlPath);
    } catch (e) {
        res.writeHead(400);
        res.end('bad request');
        return;
    }
    // En el TV, $WEBAPIS lo resuelve el runtime de Tizen; en Chromium el
    // <script> del index no existe y ensuciaba la consola con un 404. Se
    // contesta un shim vacío (no define `webapis`: el adaptador web no debe
    // creer que hay AVPlay/productinfo del televisor).
    if (decoded === '/$WEBAPIS/webapis/webapis.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end('/* shim de navegador: webapis sólo existe en Tizen */\n');
        return;
    }
    var filePath = path.normalize(path.join(config.staticRoot, decoded));
    if (filePath.indexOf(config.staticRoot) !== 0) {
        res.writeHead(403);
        res.end('forbidden');
        return;
    }
    fs.readFile(filePath, function (error, data) {
        if (error) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('not found: ' + decoded);
            return;
        }
        res.writeHead(200, {
            'Content-Type': STATIC_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
        });
        res.end(data);
    });
}

// Sesiones de reproducción en vivo (mismo origen): el contexto de firma del
// CDN {playCode, license, cdns} lo trae la app web (con SU sesión de portal)
// y este backend lo firma por petición, como el LiveHlsProxy nativo. El
// contexto vive solo en memoria con TTL; los logs no nombran
// token/licencia/host de CDN.
var liveStreams = liveStreamModule.createLiveStreamManager({
    logger: function (line) {
        process.stdout.write(line + '\n');
    }
});

// Caché en disco de trozos VOD compartida entre clientes: el primer cliente
// paga la descarga lenta del CDN de Xuper y los siguientes reciben el trozo
// al instante. Tope XUPER_PROXY_VOD_DISK_BYTES (8 GiB por defecto);
// XUPER_PROXY_VOD_DISK_DIR vacío o '0' la desactiva.
var vodDiskDirSetting = process.env.XUPER_PROXY_VOD_DISK_DIR !== undefined
    ? String(process.env.XUPER_PROXY_VOD_DISK_DIR)
    : (process.platform === 'linux' ? '/var/cache/chuper-vod' : path.join(os.tmpdir(), 'xuper-vod-cache'));
var vodStreams = vodStreamModule.createVodStreamManager({
    logger: function (line) {
        process.stdout.write(line + '\n');
    },
    vodDiskDir: vodDiskDirSetting === '0' ? '' : vodDiskDirSetting,
    vodDiskMaxBytes: Number(process.env.XUPER_PROXY_VOD_DISK_BYTES) || undefined
});

var server = http.createServer(function (req, res) {
    // Miniaturas de pósters (mismo origen): se resuelven antes del estático.
    if (imageCache && imageCache.isRoute(req.url)) {
        imageCache.handle(req, res);
        return;
    }
    // Canales propios de los reproductores (vivo y VOD): firmado en este
    // backend. Se resuelven ANTES que el estático (no son ficheros). Con el
    // widget Tizen el fetch llega cruzado (backendBase de Ajustes): streamCors
    // marca ACAO en todas estas respuestas y contesta el preflight OPTIONS.
    if (req.url && streamCors.isStreamRoute(req.url)) {
        if (streamCors.handle(req, res)) return;
        if (!liveStreams.handle(req, res) && !vodStreams.handle(req, res)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('sesión de reproducción no reconocida');
        }
        return;
    }
    // Only the recovered PortalCore routes are proxied; everything else is
    // the static frontend. Absolute-form URLs or foreign paths never enter
    // the proxy branch (proxy.handle does its own strict matching).
    var isProxyCandidate = req.url && req.url.indexOf('/api/portalCore/') === 0;
    if (isProxyCandidate) {
        if (localPortal && localPortal.handle(req, res)) return;
        proxy.handle(req, res);
        return;
    }
    serveStatic(req, res);
});

server.listen(config.port, config.bindAddress, function () {
    process.stdout.write(
        'xuper-web servido en http://' + config.bindAddress + ':' + config.port + '\n' +
        'proxy PortalCore: ' + (config.knownRoutes.length) + ' rutas conocidas, ' +
        'principal=' + config.portals.main + ', respaldo=' + (config.portals.backup || 'ninguno') + '\n' +
        'DCS: ' + (config.dcsEnabled ? 'activo' : 'inactivo') +
        ' (refresco ' + Math.round(config.dcsRefreshMs / 60000) + ' min; sin DCS válido se usa el par fijo)\n' +
        'datos locales: ' + (!localPortal ? 'inactivos' :
            'activos (' + localPortal.channelCount() + ' canales' +
            (localPortal.hasSlb() ? ', CDN ' + (localPortal.slbStatus() || {}).source : ', sin CDN') + ')') + '\n' +
        'CDN vivo: ' + (!cdnRefresher ? 'renovador desactivado' :
            'renovador automático activo (memoria; sin persistir tokens)') + '\n' +
        'catálogo VOD: ' + (!vodCatalog ? 'captura local (sin actualización)' :
            'actualización desde el portal activa (caché en memoria, TTL 10 min)') + '\n' +
        'licencias vivo: ' + (!liveLicense ? 'captura local (sin renovación)' :
            'renovación desde el portal activa (memoria; catálogo y señal por canal)') + '\n' +
        'reproducción VOD: ' + (!vodPlay ? 'solo catálogo (sin pistas ni CDN VOD)' :
            'renovación desde el portal activa (memoria; pistas por título y CDN VOD)') + '\n' +
        'miniaturas de portadas: ' + (!imageCache ? 'desactivadas' :
            'activas (/xuper/image; JPEG recodificado, caché memoria+disco TTL 7 días)') + '\n' +
        'estático: ' + config.staticRoot + '\n'
    );
});

process.on('SIGINT', function () {
    if (portalAgent) portalAgent.stop();
    if (dcsResolver) dcsResolver.stop();
    if (cdnRefresher) cdnRefresher.stop();
    if (vodCatalog) vodCatalog.stop();
    if (liveLicense) liveLicense.stop();
    if (vodPlay) vodPlay.stop();
    if (imageCache) imageCache.stop();
    server.close(function () { process.exit(0); });
});
