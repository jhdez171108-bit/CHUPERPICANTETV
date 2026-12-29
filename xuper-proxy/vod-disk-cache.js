/**
 * Caché en disco de trozos VOD (Xuper Web), compartida entre clientes.
 *
 * Cada trozo que el proxy ya bajó del CDN se guarda como archivo en `dir`: el
 * siguiente cliente que pida el mismo título (otra sesión o tras reiniciar el
 * proxy) lo recibe de disco en milisegundos sin volver a tocar el CDN. La
 * clave es el nombre del archivo que arma `vod-stream.js` (contentId + tamaño
 * + troceado + índice), nunca la URL firmada. El tope `maxBytes` se respeta
 * expulsando los trozos menos usados (LRU por fecha de lectura).
 */
'use strict';

var fs = require('fs');
var path = require('path');

var DEFAULT_MAX_BYTES = 8 * 1024 * 1024 * 1024;

function createVodDiskCache(options) {
    options = options || {};
    var dir = String(options.dir || '');
    if (!dir) return null;
    var maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES;
    var logger = options.logger || function () {};
    var index = Object.create(null); // nombre -> { size, at }
    var total = 0;
    var writing = Object.create(null);
    var warned = false;

    function warn(text) {
        if (warned) return;
        warned = true;
        logger('[vod-disk] ' + text);
    }

    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
        logger('[vod-disk] sin caché en disco: ' + (e && e.message));
        return null;
    }

    // Al arrancar se rehace el índice con lo que quedó de ejecuciones previas.
    function scan() {
        var names;
        try { names = fs.readdirSync(dir); } catch (e) { return; }
        for (var i = 0; i < names.length; i++) {
            var name = names[i];
            var file = path.join(dir, name);
            if (!/\.seg$/.test(name)) {
                if (/\.tmp$/.test(name)) {
                    try { fs.unlinkSync(file); } catch (e2) { /* nada */ }
                }
                continue;
            }
            try {
                var st = fs.statSync(file);
                if (!st.isFile() || st.size <= 0) continue;
                index[name] = { size: st.size, at: st.mtimeMs };
                total += st.size;
            } catch (e3) { /* nada */ }
        }
    }

    function evict(keep) {
        while (total > maxBytes) {
            var oldest = null;
            var oldestAt = Infinity;
            for (var name in index) {
                if (name === keep) continue;
                if (index[name].at < oldestAt) { oldestAt = index[name].at; oldest = name; }
            }
            if (!oldest) break;
            total -= index[oldest].size;
            delete index[oldest];
            try { fs.unlinkSync(path.join(dir, oldest)); } catch (e) { /* nada */ }
        }
    }

    function get(name, done) {
        if (!index[name]) {
            done(null, null);
            return;
        }
        var file = path.join(dir, name);
        fs.readFile(file, function (error, buf) {
            if (error) {
                if (index[name]) { total -= index[name].size; delete index[name]; }
                done(null, null);
                return;
            }
            var now = Date.now();
            if (index[name]) index[name].at = now;
            fs.utimes(file, new Date(now), new Date(now), function () { /* LRU en disco */ });
            done(null, buf);
        });
    }

    function put(name, buf) {
        if (!buf || !buf.length || buf.length > maxBytes) return;
        if (index[name] || writing[name]) return;
        var file = path.join(dir, name);
        var tmp = file + '.' + process.pid + '.tmp';
        writing[name] = true;
        fs.writeFile(tmp, buf, function (error) {
            if (error) {
                delete writing[name];
                warn('no se pudo escribir el trozo: ' + (error && error.message));
                return;
            }
            fs.rename(tmp, file, function (renameError) {
                delete writing[name];
                if (renameError) {
                    warn('no se pudo guardar el trozo: ' + (renameError && renameError.message));
                    try { fs.unlink(tmp, function () {}); } catch (e) { /* nada */ }
                    return;
                }
                index[name] = { size: buf.length, at: Date.now() };
                total += buf.length;
                evict(name);
            });
        });
    }

    function stats() {
        return { dir: dir, entries: Object.keys(index).length, bytes: total, maxBytes: maxBytes };
    }

    scan();
    evict(null);
    return { get: get, put: put, stats: stats };
}

module.exports = { createVodDiskCache: createVodDiskCache };
