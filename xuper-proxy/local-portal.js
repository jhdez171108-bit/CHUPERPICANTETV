/**
 * Capa de datos local del port Xuper Web.
 *
 * El operador sirve HOY dos generaciones de portal: la legacy (4.34.4), que
 * responde al probe pero devuelve `data:null` para catálogo, y la nueva
 * (49920, portal `masnew`) que solo atiende al APK real con su forma exacta
 * (cookies d/s + form-urlencoded). El protocolo directo del port no puede
 * reproducir esa segunda forma y las licencias capturadas ya caducaron.
 *
 * Esta pieza es una capa de DATOS LOCALES, no un simulador de negocio:
 *   - la sesión y el catálogo TV salen de la captura real del APK 49920
 *     (`tools/region-dumped/catalogo-live-clean.json`, 1034 canales);
 *   - el catálogo VOD se pide actualizado al portal por software
 *     (`vod-catalog.js`: getNextColumns + v3/getShelveData + v4/getItemData)
 *     cuando el renovador está activo; `vod-catalogo.json` queda como respaldo;
 *   - la identidad es la del terminal capturado (userId/SN/portal reales);
 *   - las licencias de los canales se renuevan por software contra el portal
 *     (`live-license.js`: v6/getLiveData para todo el catálogo y
 *     v4/startPlayLive por canal) cuando el renovador está activo; si no,
 *     se sirve la captura local;
 *   - el play devuelve la señal {playCode, license} renovada (o la capturada
 *     como respaldo), y `getSlbInfo` la CDN «live» del renovador
 *     (cdn-refresh.js, solo memoria) o, como respaldo, la capturada. Si esos
 *     tokens expiraron, el CDN responderá 401/403: no se inventan tokens ni
 *     URLs, y el reproductor muestra el error real.
 *   - la reproducción VOD se resuelve por software con el renovador
 *     `vod-play.js` (v10/startPlayVOD + CDN «vod» de getSlbInfo). Sin ese
 *     renovador (XUPER_PROXY_VOD_PLAY_REFRESH=false) las fichas vuelven a
 *     marcarse `catalogOnly` y el play se rechaza honestamente.
 *
 * Lo único que se hace localmente es autenticar: `v8/active` y `v8/login`
 * entregan esa sesión ya capturada. No hay contenido de demostración ni
 * campos inventados en el catálogo.
 *
 * Privacidad: los cuerpos de petición se descifran SOLO en memoria para saber
 * la ruta (columnCode/columnId/channelCode); nunca se registran. Los logs no
 * llevan token, licencia, cookie ni contraseña. Nada de esto se escribe a
 * disco: es capa de runtime.
 *
 * Activable con XUPER_PROXY_LOCAL_PORTAL=false para volver al relay puro.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var vodCatalogModule = require('./vod-catalog');

// Llave del sobre PortalCore 4.34.4, ya pública en el cliente web
// (xuper-web/js/api/protocol.js, marcador 568e194f-…). Solo se usa para leer
// el bean de la petición (columnCode/channelCode); la respuesta viaja en
// claro con `data` objeto y el cliente la acepta sin descifrar.
var PROTOCOL_KEY = Buffer.from(
    'e7af1ed7de1ffddd7bd3fe37ebdffde9ef3fe1ae39edfeb8', 'hex'
);

// Rutas que esta capa resuelve localmente. El resto sigue al relay.
var LOCAL_ROUTES = [
    '/api/portalCore/config/get',
    '/api/portalCore/v3/snToken',
    '/api/portalCore/v8/active',
    '/api/portalCore/v8/login',
    '/api/portalCore/getNextColumns',
    '/api/portalCore/getHome',
    '/api/portalCore/v3/searchByName',
    '/api/portalCore/v3/getShelveData',
    '/api/portalCore/v4/getItemData',
    '/api/portalCore/v10/startPlayVOD',
    '/api/portalCore/v6/getLiveData',
    '/api/portalCore/v7/getLiveData',
    '/api/portalCore/v4/startPlayLive',
    '/api/portalCore/v5/startPlayLive',
    '/api/portalCore/v14/getSlbInfo',
    '/api/portalCore/v15/getSlbInfo',
    '/api/portalCore/v5/heartbeat',
    '/api/portalCore/v3/getProgram'
];

// Identidad real del terminal capturado (cache.config.xml del APK 49920).
var IDENTITY = {
    userId: '987426060',
    portalCode: 'masnew',
    sn: 'e4245b3d26b2ff211a688fb17e0f50e7',
    columnId: 76182,
    columnName: 'ChannelList'
};

var BODY_LIMIT = 512 * 1024;
var VOD_SECTIONS = [
    { key: 'movies', columnId: 87027, name: 'Películas gratuitas' },
    { key: 'kids', columnId: 87029, name: 'Selección infantil' },
    { key: 'other', name: 'Otras fichas del catálogo' }
];
var VOD_TEXT_FIELDS = [
    'alias', 'tags', 'description', 'actorDisplay', 'director', 'duration', 'releaseTime', 'originalCountry'
];

// Proyección explícita: nunca devolver el objeto de origen completo. El ID
// identifica una ficha, no una pista ni una ruta de reproducción.
function vodMetadata(source) {
    if (!source || typeof source.contentId !== 'string' ||
        !/^[a-z0-9_-]{1,80}$/i.test(source.contentId) ||
        typeof source.name !== 'string' || !source.name.trim() ||
        (source.contentType !== 'movie' && source.contentType !== 'teleplay')) return null;

    var asset = {
        contentId: source.contentId,
        name: source.name.trim(),
        contentType: source.contentType,
        type: source.contentType === 'teleplay' ? '2' : '1'
    };
    for (var i = 0; i < VOD_TEXT_FIELDS.length; i++) {
        var key = VOD_TEXT_FIELDS[i];
        if (typeof source[key] === 'string' && source[key].trim()) asset[key] = source[key].trim();
    }
    if (Number.isFinite(source.score) && source.score > 0 && source.score <= 10) asset.score = source.score;
    // Solo referencias públicas de imagen por HTTPS, sin consulta, fragmento
    // ni credenciales. El backend no descarga pósteres.
    if (typeof source.posterUrl === 'string' &&
        /^https:\/\/[a-z0-9.-]+\/public\/images\/[a-z0-9_-][a-z0-9_.-]*$/i.test(source.posterUrl)) {
        asset.posterUrl = source.posterUrl;
    }
    return asset;
}

function isLocalRoute(url) {
    for (var i = 0; i < LOCAL_ROUTES.length; i++) {
        if (LOCAL_ROUTES[i] === url) return true;
    }
    return false;
}

// Sobres 3DES/ECB/PKCS5 del cliente: hex(base64(ciphertext)). Devuelve el
// objeto JSON o null si el cuerpo no es un sobre válido (se intenta JSON
// plano antes de rendirse).
function decodeBean(raw) {
    var text = String(raw || '').trim();
    if (!text) return {};
    if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) {
        try {
            var base64 = Buffer.from(text, 'hex').toString('latin1');
            var cipher = Buffer.from(base64, 'base64');
            var decipher = crypto.createDecipheriv('des-ede3', PROTOCOL_KEY, null);
            decipher.setAutoPadding(true);
            var plain = Buffer.concat([decipher.update(cipher), decipher.final()]);
            var value = JSON.parse(plain.toString('utf8'));
            if (value && typeof value === 'object') return value;
        } catch (e) {
            // No era un sobre cifrado; sigue con el JSON plano.
        }
    }
    try {
        var json = JSON.parse(text);
        return json && typeof json === 'object' ? json : {};
    } catch (e2) {
        return {};
    }
}

function readBody(req, callback) {
    var chunks = [];
    var total = 0;
    var done = false;
    req.on('data', function (chunk) {
        if (done) return;
        total += chunk.length;
        if (total > BODY_LIMIT) {
            done = true;
            callback(new Error('body_limit'), null);
            req.resume();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', function () {
        if (done) return;
        done = true;
        callback(null, Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', function () {
        if (done) return;
        done = true;
        callback(new Error('body_read'), null);
    });
}

function sendJson(res, status, payload) {
    var text = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    res.end(text);
}

function ok(data) {
    return { returnCode: '0', errorMessage: '', data: data };
}

function createLocalPortal(options) {
    options = options || {};
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var catalogPath = options.catalogPath || path.join(
        __dirname, '..', 'tools', 'region-dumped', 'catalogo-live-clean.json'
    );
    var slbPath = options.slbPath || path.join(
        __dirname, '..', 'tools', 'region-dumped', 'slb-live.json'
    );
    var vodCatalogPath = options.vodCatalogPath || path.join(
        __dirname, '..', 'tools', 'region-dumped', 'vod-catalogo.json'
    );

    // Renovador de CDN por software (opcional): si está presente, sus
    // entradas vigentes (solo memoria) mandan sobre la captura en disco.
    var cdnRefresher = options.cdnRefresher || null;

    // Catálogo VOD en vivo (opcional). Si falta o falla, se sirve la captura
    // estática `vod-catalogo.json` sin inventar filas ni fichas.
    var vodCatalog = options.vodCatalog || null;

    // Renovador de licencias/catálogo de vivo por software (opcional). Si
    // falta o falla, se sirve la captura local `catalogo-live-clean.json`.
    var liveLicense = options.liveLicense || null;

    // Renovador de reproducción VOD por software (opcional): pistas/licencias
    // de v10/startPlayVOD y CDN «vod» de getSlbInfo. Sin él, las fichas quedan
    // en modo solo catálogo (sin reproducción).
    var vodPlay = options.vodPlay || null;
    var playbackEnabled = !!vodPlay;

    // Token de sesión local: opaco, por proceso, nunca se escribe ni se loguea.
    var userToken = 'local-' + crypto.randomBytes(16).toString('hex');

    var channels = [];
    var byCode = Object.create(null);
    var liveRecommend = [{ columnId: IDENTITY.columnId, name: IDENTITY.columnName }];
    var slbData = null;
    var vodRows = [];
    var vodByColumn = Object.create(null);
    var vodById = Object.create(null);

    function loadCatalog() {
        var raw;
        try {
            raw = fs.readFileSync(catalogPath, 'utf8');
        } catch (e) {
            logger('[local-portal] catálogo no disponible: ' + path.basename(catalogPath) +
                ' (se sirve lista vacía)');
            return;
        }
        var parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (e2) {
            logger('[local-portal] catálogo ilegible: ' + path.basename(catalogPath));
            return;
        }
        var list = Array.isArray(parsed) ? parsed : [];
        for (var i = 0; i < list.length; i++) {
            var channel = list[i];
            if (!channel || typeof channel !== 'object') continue;
            var code = String(channel.channelCode || '');
            if (!code) continue;
            channels.push(channel);
            byCode[code] = channel;
        }
        logger('[local-portal] catálogo real cargado: ' + channels.length +
            ' canales (columna ' + IDENTITY.columnId + ')');
    }

    function loadVodCatalog() {
        var sections;
        try {
            sections = JSON.parse(fs.readFileSync(vodCatalogPath, 'utf8'));
        } catch (e) {
            logger('[local-portal] catálogo VOD no disponible (se sirve lista vacía)');
            return;
        }
        if (!sections || typeof sections !== 'object' || Array.isArray(sections)) {
            logger('[local-portal] formato de catálogo VOD no reconocido');
            return;
        }
        var count = 0;
        VOD_SECTIONS.forEach(function (section) {
            var entries = sections[section.key];
            if (!Array.isArray(entries)) return;
            var row = { name: section.name, assetList: [] };
            if (section.columnId) row.columnId = section.columnId;
            entries.forEach(function (entry) {
                var asset = vodMetadata(entry);
                if (!asset || vodById[asset.contentId]) return;
                vodById[asset.contentId] = asset;
                row.assetList.push(asset);
                count += 1;
            });
            if (!row.assetList.length) return;
            vodRows.push(row);
            if (section.columnId) vodByColumn[IDENTITY.portalCode + '_' + section.key] = [row];
        });
        logger('[local-portal] catálogo VOD: ' + count + ' fichas' +
            (playbackEnabled ? '' : ' (solo catálogo)'));
    }

    // getSlbInfo de TV capturado: se convierte a la forma que el
    // cliente firma. El par (host, authBase) viaja tal cual, sin cruzarlo.
    function loadSlb() {
        var raw;
        try {
            raw = fs.readFileSync(slbPath, 'utf8');
        } catch (e) {
            return;
        }
        var parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (e2) {
            return;
        }
        var list = parsed && Array.isArray(parsed.cdn_list) ? parsed.cdn_list : [];
        var cdns = [];
        for (var i = 0; i < list.length; i++) {
            var cdn = list[i];
            if (!cdn || String(cdn.buss || '') !== 'live') continue;
            var auth = Array.isArray(cdn.auths) && cdn.auths.length ? String(cdn.auths[0]) : '';
            if (!auth) continue;
            cdns.push({
                tag: 'live',
                buss: 'live',
                main_addr: String(cdn.main_addr || ''),
                spare_addr: String(cdn.spare_addr || ''),
                sign_type: 'cfl',
                url_list: [{ url: auth, sign_type: 'cfl' }]
            });
        }
        if (cdns.length) {
            slbData = {
                cdn_list: cdns,
                invalidTime: '14400'
            };
            logger('[local-portal] CDN de vivo capturado disponible: ' + cdns.length +
                ' entrada(s); los tokens pueden estar caducados');
        }
    }

    loadCatalog();
    loadSlb();
    loadVodCatalog();

    // CDN vigente: primero el renovador en memoria, luego la captura de disco.
    function currentSlb() {
        if (cdnRefresher) {
            var live = cdnRefresher.getData();
            if (live) return live;
        }
        return slbData;
    }

    function slbDetail(data) {
        if (!data) return 'sin-cdn';
        if (!cdnRefresher) return 'cdn';
        var status = cdnRefresher.status();
        return 'cdn-' + (status.valid ? 'vigente' : 'caducado') + '-' + (status.source || 'desconocido');
    }

    function sessionData(userName) {
        var data = {
            userId: IDENTITY.userId,
            userToken: userToken,
            userIdentity: '1',
            hasPay: '0',
            accountType: '1',
            heartBeatTime: '',
            availableTime: '',
            playlistUrl: '',
            portalCodeList: [{
                portalCode: IDENTITY.portalCode,
                portalName: 'masnew'
            }]
        };
        if (userName) data.userName = String(userName);
        return data;
    }

    function findChannel(code) {
        var key = String(code || '');
        if (byCode[key]) return byCode[key];
        // El playCode suele ser el mismo channelCode, pero no siempre.
        for (var i = 0; i < channels.length; i++) {
            if (String(channels[i].channelCode || '') === key) return channels[i];
            var addresses = channels[i].liveAddressList || [];
            for (var j = 0; j < addresses.length; j++) {
                if (String(addresses[j].playCode || '') === key) return channels[i];
            }
        }
        return null;
    }

    // `catalogOnly` solo se marca cuando no hay renovador de reproducción
    // (modo catálogo puro). Con reproducción activa se retira de cualquier
    // ficha que lo traiga de una captura o de un renovador antiguo.
    function decorateAsset(asset) {
        if (!asset || typeof asset !== 'object') return asset;
        if (playbackEnabled) {
            if (asset.catalogOnly === undefined) return asset;
            var plain = Object.assign({}, asset);
            delete plain.catalogOnly;
            return plain;
        }
        if (asset.catalogOnly === true) return asset;
        return Object.assign({}, asset, { catalogOnly: true });
    }

    function decorateRows(rows) {
        if (!Array.isArray(rows)) return rows;
        return rows.map(function (row) {
            if (!row || typeof row !== 'object') return row;
            var out = Object.assign({}, row);
            if (Array.isArray(row.assetList)) out.assetList = row.assetList.map(decorateAsset);
            if (Array.isArray(row.aggregationList)) out.aggregationList = decorateRows(row.aggregationList);
            return out;
        });
    }

    function staticShelveData(bean) {
        var columnId = Number(bean && bean.columnId);
        var pageNum = Math.max(1, Math.floor(Number(bean && bean.pageNum) || 1));
        var pageSize = Math.min(100, Math.max(1, Math.floor(Number(bean && bean.pageSize) || 20)));
        var source = [];
        for (var i = 0; i < vodRows.length; i++) {
            if (Number(vodRows[i].columnId) === columnId) {
                source = Array.isArray(vodRows[i].assetList) ? vodRows[i].assetList : [];
                break;
            }
        }
        var total = source.length;
        var start = (pageNum - 1) * pageSize;
        return {
            columnId: columnId,
            columnType: typeof bean.columnType === 'string' && bean.columnType ? bean.columnType : '2',
            pageNum: pageNum,
            pageSize: pageSize,
            version: '',
            totalSize: total,
            assetListTotalSize: total,
            assetList: source.slice(start, start + pageSize),
            hasMore: pageNum * pageSize < total
        };
    }

    function cleanShelveResult(result, bean) {
        return {
            columnId: Number(result.columnId) || Number(bean.columnId) || 0,
            columnType: String(result.columnType || bean.columnType || '2'),
            pageNum: Number(result.pageNum) || 1,
            pageSize: Number(result.pageSize) || 20,
            version: typeof result.version === 'string' ? result.version : '',
            totalSize: Number(result.totalSize) || 0,
            assetListTotalSize: Number(result.assetListTotalSize !== undefined
                ? result.assetListTotalSize : result.totalSize) || 0,
            assetList: Array.isArray(result.assetList) ? result.assetList : [],
            hasMore: !!result.hasMore
        };
    }

    // Búsqueda sobre la captura local (respaldo si el renovador no está o el
    // portal falla): solo fichas reales de la captura, sin inventar resultados.
    function staticSearch(query, pageNum, pageSize) {
        var lower = String(query || '').toLowerCase();
        var matches = [];
        var seen = Object.create(null);
        for (var i = 0; i < vodRows.length; i++) {
            var assets = Array.isArray(vodRows[i].assetList) ? vodRows[i].assetList : [];
            for (var j = 0; j < assets.length; j++) {
                var asset = assets[j];
                if (!asset || !asset.contentId || seen[asset.contentId]) continue;
                if (String(asset.name || '').toLowerCase().indexOf(lower) < 0) continue;
                seen[asset.contentId] = true;
                matches.push(decorateAsset(asset));
            }
        }
        var start = (pageNum - 1) * pageSize;
        return {
            totalSize: matches.length,
            searchItemList: [{ itemList: matches.slice(start, start + pageSize) }]
        };
    }

    function shelvePayload(result, bean) {
        var data = cleanShelveResult(result || {}, bean);
        data.assetList = data.assetList.map(decorateAsset);
        if (!playbackEnabled) data.catalogOnly = true;
        return data;
    }

    function staticLiveData() {
        return {
            channelList: channels,
            dataVersion: '',
            pageNum: 1,
            pageSize: channels.length,
            total: channels.length
        };
    }

    function handle(req, res, route) {
        var url = String(route || req.url || '').split('?')[0];
        if (!isLocalRoute(url)) return false;
        if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('método no permitido');
            return true;
        }
        var started = Date.now();
        readBody(req, function (error, raw) {
            if (error) {
                res.writeHead(error.message === 'body_limit' ? 413 : 400, {
                    'Content-Type': 'text/plain; charset=utf-8'
                });
                res.end('petición ilegible');
                return;
            }
            var bean = decodeBean(raw);
            var columnCode = typeof bean.columnCode === 'string' ? bean.columnCode : '';
            var isLiveColumn = /_live$/i.test(columnCode);
            var isVodPlay = url === '/api/portalCore/v10/startPlayVOD';
            var isVodSearch = url === '/api/portalCore/v3/searchByName';
            var readsVod = (url === '/api/portalCore/getNextColumns' && !isLiveColumn) ||
                url === '/api/portalCore/getHome' ||
                isVodSearch ||
                url === '/api/portalCore/v3/getShelveData' ||
                url === '/api/portalCore/v4/getItemData' ||
                isVodPlay;
            function finish(status, payload, detail) {
                sendJson(res, status, payload);
                logger('[local-portal] ' + url.replace('/api/portalCore', '') +
                    ' ' + detail + ' ms=' + (Date.now() - started));
            }
            if (readsVod && (bean.userToken !== userToken || bean.userId !== IDENTITY.userId ||
                bean.portalCode !== IDENTITY.portalCode)) {
                // Es una sesión local, no una sesión del proveedor.
                finish(401, {
                    returnCode: '401',
                    errorMessage: isVodPlay
                        ? 'Se requiere una sesión local para reproducir.'
                        : 'Se requiere una sesión local para consultar el catálogo.'
                }, isVodPlay ? 'play-sin-sesión' : 'consulta-sin-sesión');
                return;
            }
            if (url === '/api/portalCore/config/get') {
                // El probe del APK solo exige JSON 2xx; se replica el sobre.
                finish(200, { code: 200, msg: '请求成功' }, '');
                return;
            }
            if (url === '/api/portalCore/v3/snToken') {
                finish(200, ok({ sn: IDENTITY.sn, snToken: '', isNew: '1' }), 'sn');
                return;
            }
            if (url === '/api/portalCore/v8/active') {
                finish(200, ok(sessionData('')), 'sesión-terminal');
                return;
            }
            if (url === '/api/portalCore/v8/login') {
                // La capa local acepta el login de cuenta y entrega la sesión
                // del terminal capturado. El userName se devuelve para que la
                // UI muestre la cuenta; la contraseña no se lee ni se guarda.
                finish(200, ok(sessionData(bean && bean.userName)), 'sesión-usuario');
                return;
            }
            if (url === '/api/portalCore/getNextColumns') {
                if (isLiveColumn) {
                    finish(200, ok({ recommendList: liveRecommend }), 'live');
                    return;
                }
                var staticRows = vodByColumn[columnCode] || [];
                var prefix = IDENTITY.portalCode + '_';
                var suffix = columnCode.indexOf(prefix) === 0
                    ? columnCode.slice(prefix.length).toLowerCase() : '';
                if (!vodCatalog || vodCatalogModule.TAB_SUFFIXES.indexOf(suffix) < 0) {
                    finish(200, ok({ recommendList: decorateRows(staticRows) }), 'columnas-vod');
                    return;
                }
                vodCatalog.getTab(suffix).then(function (result) {
                    var data = {
                        recommendList: decorateRows(result && Array.isArray(result.rows) ? result.rows : [])
                    };
                    if (result && result.version) data.version = result.version;
                    finish(200, ok(data), 'columnas-vod-' + ((result && result.source) || 'portal'));
                }, function () {
                    // Fallo del portal: se conserva la captura local de respaldo.
                    finish(200, ok({ recommendList: decorateRows(staticRows) }), 'columnas-vod-respaldo');
                });
                return;
            }
            if (url === '/api/portalCore/getHome') {
                if (!vodCatalog) {
                    finish(200, ok({ recommendList: decorateRows(vodRows) }), 'portada-vod');
                    return;
                }
                vodCatalog.getHome().then(function (result) {
                    var data = {
                        recommendList: decorateRows(result && Array.isArray(result.rows) ? result.rows : [])
                    };
                    if (result && result.version) data.version = result.version;
                    finish(200, ok(data), 'portada-vod-' + ((result && result.source) || 'portal'));
                }, function () {
                    finish(200, ok({ recommendList: decorateRows(vodRows) }), 'portada-vod-respaldo');
                });
                return;
            }
            if (url === '/api/portalCore/v3/searchByName') {
                var searchQuery = typeof bean.value === 'string'
                    ? bean.value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
                if (searchQuery.length > 80) searchQuery = searchQuery.slice(0, 80);
                var searchPageNum = Math.max(1, Math.floor(Number(bean.pageNum) || 1));
                var searchPageSize = Math.min(50, Math.max(1, Math.floor(Number(bean.pageSize) || 30)));
                if (!searchQuery) {
                    finish(200, ok({ totalSize: 0, searchItemList: [] }), 'búsqueda-vacía');
                    return;
                }
                if (!vodCatalog) {
                    finish(200, ok(staticSearch(searchQuery, searchPageNum, searchPageSize)),
                        'búsqueda-local');
                    return;
                }
                vodCatalog.search(searchQuery, {
                    pageNum: searchPageNum,
                    pageSize: searchPageSize,
                    type: bean.type
                }).then(function (result) {
                    finish(200, ok({
                        totalSize: result && Number.isFinite(result.totalSize) ? result.totalSize : 0,
                        searchItemList: result && Array.isArray(result.searchItemList)
                            ? result.searchItemList : []
                    }), 'búsqueda-' + ((result && result.source) || 'portal'));
                }, function (error) {
                    // Portal caído o error de sesión tras el reintento: se usa la
                    // captura local como respaldo, sin inventar fichas.
                    var reason = String((error && error.returnCode) || (error && error.message) || 'error')
                        .replace(/[\r\n]+/g, ' ').slice(0, 60);
                    finish(200, ok(staticSearch(searchQuery, searchPageNum, searchPageSize)),
                        'búsqueda-respaldo-' + reason);
                });
                return;
            }
            if (url === '/api/portalCore/v3/getShelveData') {
                if (!vodCatalog) {
                    finish(200, ok(shelvePayload(staticShelveData(bean), bean)), 'fichas-columna-local');
                    return;
                }
                vodCatalog.getShelveData(bean).then(function (result) {
                    finish(200, ok(shelvePayload(result || {}, bean)),
                        'fichas-columna-' + ((result && result.source) || 'portal'));
                }, function () {
                    finish(200, ok(shelvePayload(staticShelveData(bean), bean)), 'fichas-columna-respaldo');
                });
                return;
            }
            if (url === '/api/portalCore/v4/getItemData') {
                var contentId = typeof bean.contentId === 'string' ? bean.contentId : '';
                function finishStaticItem() {
                    var staticAsset = contentId ? vodById[contentId] : null;
                    var payload = { assetData: decorateAsset(staticAsset) || null };
                    if (!playbackEnabled) payload.catalogOnly = true;
                    finish(200, ok(payload), staticAsset ? 'ficha-vod' : 'ficha-no-disponible');
                }
                if (!vodCatalog || !contentId) {
                    finishStaticItem();
                    return;
                }
                var itemType = typeof bean.type === 'string' && bean.type ? bean.type : '1';
                vodCatalog.getItem(contentId, itemType).then(function (result) {
                    var asset = result && result.asset ? decorateAsset(result.asset) : null;
                    if (asset) {
                        var payload = { assetData: asset };
                        if (!playbackEnabled) payload.catalogOnly = true;
                        finish(200, ok(payload), 'ficha-vod-portal');
                    } else {
                        finishStaticItem();
                    }
                }, function () {
                    finishStaticItem();
                });
                return;
            }
            if (url === '/api/portalCore/v10/startPlayVOD') {
                if (!playbackEnabled) {
                    // Modo catálogo puro (renovador de reproducción desactivado):
                    // no se reenvía el intento ni se inventan licencias.
                    finish(200, {
                        returnCode: 'VOD_SOLO_CATALOGO',
                        errorMessage: 'No disponible para reproducir. El catálogo local solo incluye fichas.',
                        data: null
                    }, 'vod-sin-reproducción');
                    return;
                }
                var playContentId = bean && typeof bean.contentId === 'string'
                    ? bean.contentId.trim() : '';
                var playSeriesId = bean && typeof bean.seriesContentId === 'string'
                    ? bean.seriesContentId.trim() : '';
                if (!playContentId) {
                    finish(200, {
                        returnCode: 'VOD_NO_DISPONIBLE',
                        errorMessage: 'No se indicó el contenido que se quiere reproducir.',
                        data: null
                    }, 'vod-play-sin-id');
                    return;
                }
                vodPlay.getPlay({
                    contentId: playContentId,
                    seriesContentId: playSeriesId
                }).then(function (result) {
                    var playData = result && result.data ? result.data : null;
                    if (!playData) {
                        finish(200, {
                            returnCode: 'VOD_NO_DISPONIBLE',
                            errorMessage: 'El portal no devolvió pistas reproducibles para este título.',
                            data: null
                        }, 'vod-play-sin-pistas');
                        return;
                    }
                    finish(200, ok(playData), 'vod-play-' + ((result && result.source) || 'portal'));
                }, function (error) {
                    var reason = String(error && error.message || error || 'error')
                        .replace(/[\r\n]+/g, ' ').slice(0, 80);
                    finish(200, {
                        returnCode: 'VOD_NO_DISPONIBLE',
                        errorMessage: 'No se pudo preparar la reproducción VOD en el portal.',
                        data: null
                    }, 'vod-play-error-' + reason);
                });
                return;
            }
            if (url === '/api/portalCore/v6/getLiveData' ||
                url === '/api/portalCore/v7/getLiveData') {
                if (!liveLicense) {
                    finish(200, ok(staticLiveData()), channels.length + ' canales');
                    return;
                }
                liveLicense.getCatalog().then(function (result) {
                    var list = result && Array.isArray(result.channels) && result.channels.length
                        ? result.channels : channels;
                    var data = {
                        channelList: list,
                        dataVersion: result && result.dataVersion ? String(result.dataVersion) : '',
                        expireTimeStr: result && result.expireTimeStr ? String(result.expireTimeStr) : '',
                        channelListTotalSize: list.length,
                        pageNum: 1,
                        pageSize: list.length,
                        total: list.length
                    };
                    finish(200, ok(data), 'live-' + ((result && result.source) || 'portal') +
                        ' ' + list.length + ' canales');
                }, function () {
                    // Portal caído: se conserva la captura local de respaldo.
                    finish(200, ok(staticLiveData()), 'live-respaldo ' + channels.length + ' canales');
                });
                return;
            }
            if (url === '/api/portalCore/v4/startPlayLive' ||
                url === '/api/portalCore/v5/startPlayLive') {
                function finishStaticLivePlay() {
                    var channel = findChannel(bean && bean.channelCode);
                    finish(200, ok({
                        channelCode: channel ? String(channel.channelCode || '') : '',
                        name: channel ? String(channel.name || '') : '',
                        liveAddressList: channel && Array.isArray(channel.liveAddressList)
                            ? channel.liveAddressList : []
                    }), channel ? 'señal' : 'canal-desconocido');
                }
                var requestedCode = bean && typeof bean.channelCode === 'string'
                    ? bean.channelCode.trim() : '';
                if (!liveLicense || !requestedCode) {
                    finishStaticLivePlay();
                    return;
                }
                liveLicense.getChannel(requestedCode, bean.columnId).then(function (result) {
                    var directions = result && Array.isArray(result.liveAddressList)
                        ? result.liveAddressList : [];
                    if (!directions.length) {
                        finishStaticLivePlay();
                        return;
                    }
                    var known = findChannel(requestedCode);
                    finish(200, ok({
                        channelCode: requestedCode,
                        name: (result && result.name) || (known && known.name) || '',
                        liveAddressList: directions
                    }), 'señal-' + ((result && result.source) || 'portal'));
                }, function () {
                    // Portal caído: se conserva la señal capturada del canal.
                    finishStaticLivePlay();
                });
                return;
            }
            if (url === '/api/portalCore/v14/getSlbInfo' ||
                url === '/api/portalCore/v15/getSlbInfo') {
                var activeSlb = currentSlb();
                if (cdnRefresher && (!activeSlb || !cdnRefresher.status().valid)) {
                    // Caducado o ausente: se pide renovación en segundo plano;
                    // esta respuesta sigue sirviendo lo que haya (sin inventar).
                    cdnRefresher.refresh().catch(function () {});
                }
                if (!playbackEnabled) {
                    finish(200, ok(activeSlb || { cdn_list: [] }), slbDetail(activeSlb));
                    return;
                }
                vodPlay.getSlb().then(function (result) {
                    var baseList = activeSlb && Array.isArray(activeSlb.cdn_list) ? activeSlb.cdn_list : [];
                    var merged = [];
                    for (var i = 0; i < baseList.length; i++) {
                        if (baseList[i] && String(baseList[i].tag || '') !== 'vod') merged.push(baseList[i]);
                    }
                    var vodList = result && Array.isArray(result.cdn_list) ? result.cdn_list : [];
                    for (var j = 0; j < vodList.length; j++) merged.push(vodList[j]);
                    var invalidTime = result && result.invalidTime
                        ? String(result.invalidTime)
                        : (activeSlb && activeSlb.invalidTime ? String(activeSlb.invalidTime) : '14400');
                    finish(200, ok({ cdn_list: merged, invalidTime: invalidTime }),
                        'slb-vod-' + slbDetail(activeSlb) + '-' + ((result && result.source) || 'portal'));
                }, function () {
                    // Sin SLB VOD: se conserva la CDN de vivo (o nada), sin inventar.
                    finish(200, ok(activeSlb || { cdn_list: [] }),
                        slbDetail(activeSlb) + '-vod-no-disponible');
                });
                return;
            }
            if (url === '/api/portalCore/v5/heartbeat') {
                finish(200, ok({}), 'ok');
                return;
            }
            if (url === '/api/portalCore/v3/getProgram') {
                finish(200, ok({ programList: [] }), 'vacío');
                return;
            }
            finish(200, ok({}), 'ok');
        });
        return true;
    }

    return {
        handle: handle,
        channelCount: function () { return channels.length; },
        hasSlb: function () { return !!currentSlb(); },
        slbStatus: function () {
            if (cdnRefresher) return cdnRefresher.status();
            return slbData ? { source: 'capturado', valid: true } : null;
        },
        vodStatus: function () {
            return vodCatalog ? vodCatalog.status() : null;
        },
        liveStatus: function () {
            return liveLicense ? liveLicense.status() : null;
        },
        vodPlayStatus: function () {
            return vodPlay ? vodPlay.status() : null;
        }
    };
}

module.exports = {
    createLocalPortal: createLocalPortal,
    decodeBean: decodeBean,
    LOCAL_ROUTES: LOCAL_ROUTES
};
