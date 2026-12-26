/**
 * CORS compartido de las rutas de señal/vídeo del backend: /xuper/live y
 * /xuper/vod.
 *
 * En Chromium la app se sirve del MISMO backend y no necesita CORS. En el
 * widget Tizen el backend vive en otro origen (backendBase de Ajustes): ahí el
 * fetch cruzado sí lo exige — el POST openstream lleva Content-Type JSON y
 * dispara el preflight OPTIONS, y hls.js pide los trozos por XHR. El runtime
 * Tizen no aplica CORS a su fetch nativo, pero las cabeceras no le perjudican.
 *
 * El punto es el despachador de server.js: con setHeader el ACAO sobrevive a
 * cada writeHead de los módulos (200 JSON del openstream, playlist, trozos,
 * errores 4xx/5xx del CDN), sin tocar los módulos uno a uno.
 */
'use strict';

var HEADERS = {
    // Origen abierto de propósito: el widget del operador llega con origin
    // nulo del TV, la app Chromium del propio operador y AVPlay. No convierte
    // el backend en área pública: las rutas siguen cerradas (sin sesión no hay
    // copia que recibir) y ningún dato de sesión viaja en estas respuestas.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
};

/** true si la URL pertenece a las rutas de señal/vídeo de este backend. */
function isStreamRoute(url) {
    var path = String(url || '').split('?')[0];
    return path.indexOf('/xuper/live/') === 0 || path.indexOf('/xuper/vod/') === 0;
}

/**
 * En el despachador (server.js y los mocks de prueba): marca ACAO en todas
 * las respuestas de la ruta y contesta el preflight OPTIONS con 204. Devuelve
 * true sólo si YA respondió (preflight); con false el despachador sigue su
 * curso normal y las respuestas que escriban los módulos llevarán el ACAO.
 */
function handle(req, res) {
    if (!isStreamRoute(String(req.url || ''))) return false;
    res.setHeader('Access-Control-Allow-Origin', HEADERS['Access-Control-Allow-Origin']);
    if (req.method === 'OPTIONS') {
        res.writeHead(204, HEADERS);
        res.end();
        return true;
    }
    return false;
}

module.exports = { HEADERS: HEADERS, isStreamRoute: isStreamRoute, handle: handle };
