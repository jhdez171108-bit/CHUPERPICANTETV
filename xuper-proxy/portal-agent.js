/**
 * Agente de portal: mantiene al día los servidores de Xuper y reconecta solo
 * cuando el operador muda de hosts.
 *
 *  - Cada `refreshMs` rehace el handshake DCS (n1/v1) y actualiza el snapshot
 *    de hosts que comparten todos los módulos (vivo, VOD, catálogo y CDN).
 *  - Cada `probeMs` sondea con un TCP connect el host principal publicado.
 *    Tras `failuresToRefresh` fallos seguidos (p. ej. el host viejo ya no
 *    contesta porque Xuper se mudó) fuerza un refresco inmediato del DCS.
 *  - Cada `httpProbeMs` pide una sesión anónima al portal (v8/active): si el
 *    host sigue abierto pero dejó de servir la API, también se fuerza el DCS.
 *  - El proxy avisa con `noteFailure()` cuando una petición real se queda sin
 *    respuesta; dos avisos separados en el tiempo disparan el refresco.
 *  - Si el par cambia, lo registra una sola vez y los módulos lo usan en la
 *    siguiente petición (establecen sesión nueva contra el host nuevo).
 *
 * Sin dependencias externas: net para el sondeo; el resto es el resolver.
 */
'use strict';

var net = require('net');
var https = require('https');

function originHost(origin) {
    var m = /^https?:\/\/([a-z0-9.\-]+)(?::(\d+))?/i.exec(String(origin || ''));
    return m ? { host: m[1], port: Number(m[2] || 443) } : null;
}

// Sondeo TCP simple: basta con saber si el host publicado sigue vivo.
function defaultProbe(host, port, timeoutMs, done) {
    var socket = net.connect({ host: host, port: port });
    var finished = false;
    function finish(ok) {
        if (finished) return;
        finished = true;
        try { socket.destroy(); } catch (e) { /* nada */ }
        done(ok);
    }
    socket.setTimeout(timeoutMs, function () { finish(false); });
    socket.on('connect', function () { finish(true); });
    socket.on('error', function () { finish(false); });
}

// La API del portal (v8/active) es la misma llamada anónima que hace el addon
// al arrancar. Si el host sigue abierto pero deja de dar sesión, el tráfico
// real ya falla aunque el TCP conecte: eso también delata una mudanza.
function defaultHttpProbe(origin, timeoutMs, done) {
    var target;
    try { target = new URL('/api/portalCore/v8/active', origin); } catch (e) { done(false); return; }
    var body = '{}';
    var finished = false;
    function finish(ok) {
        if (finished) return;
        finished = true;
        done(ok);
    }
    var request = https.request(target, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'content-length': String(body.length)
        },
        timeout: timeoutMs
    }, function (response) {
        var ok = response.statusCode === 200;
        response.resume();
        response.on('end', function () { finish(ok); });
        response.on('error', function () { finish(ok); });
    });
    request.on('timeout', function () { request.destroy(new Error('http probe timeout')); });
    request.on('error', function () { finish(false); });
    request.end(body);
}

/**
 * options:
 *   refresh()  -> Promise: fuerza handshake DCS nuevo (dcsResolver.refresh)
 *   current()  -> { main, backup, source }: último par resuelto (sin red)
 *   snapshot   -> objeto mutable compartido con los módulos (se actualiza aquí)
 *   refreshMs  -> cada cuánto se revalida el DCS (por defecto 3 min)
 *   probeMs    -> cada cuánto se sondea el host principal (por defecto 30 s)
 *   httpProbeMs-> cada cuánto se prueba la API del portal (por defecto 60 s)
 *   probeTimeoutMs / failuresToRefresh / connect / httpProbe / httpFailuresToRefresh
 *                (inyectables en tests)
 *   logger(line) opcional
 */
function createPortalAgent(options) {
    options = options || {};
    var refreshFn = typeof options.refresh === 'function' ? options.refresh : null;
    var currentFn = typeof options.current === 'function' ? options.current : null;
    var snapshot = options.snapshot || null;
    var logger = typeof options.logger === 'function' ? options.logger : function () {};
    var refreshMs = Math.max(10000, Number(options.refreshMs) || 180000);
    var probeMs = Math.max(1000, Number(options.probeMs) || 30000);
    var probeTimeoutMs = Math.max(500, Number(options.probeTimeoutMs) || 6000);
    var failuresToRefresh = Math.max(1, Number(options.failuresToRefresh) || 2);
    var httpProbeMs = Math.max(1000, Number(options.httpProbeMs) || 60000);
    var httpFailuresToRefresh = Math.max(1, Number(options.httpFailuresToRefresh) || 2);
    var failureWindowMs = Math.max(1, Number(options.failureWindowMs) || 20000);
    var connect = typeof options.connect === 'function' ? options.connect : defaultProbe;
    var httpProbe = typeof options.httpProbe === 'function' ? options.httpProbe : defaultHttpProbe;

    var refreshTimer = null;
    var probeTimer = null;
    var httpTimer = null;
    var failures = 0;
    var httpFailures = 0;
    var lastFailureAt = 0;
    var refreshing = null;
    var started = false;
    var stats = {
        refreshes: 0,
        forced: 0,
        lastChangeAt: 0,
        lastProbeOkAt: 0,
        lastProbeFailAt: 0,
        lastHttpOkAt: 0,
        lastHttpFailAt: 0
    };

    function pairNow() {
        if (currentFn) {
            try { return currentFn() || {}; } catch (e) { /* snapshot */ }
        }
        return snapshot || {};
    }

    // Copia el par resuelto al snapshot compartido; devuelve true si cambió.
    function apply(pair) {
        if (!snapshot || !pair || !pair.main) return false;
        var changed = snapshot.main !== pair.main ||
            String(snapshot.backup || '') !== String(pair.backup || '');
        snapshot.main = pair.main;
        snapshot.backup = pair.backup || '';
        snapshot.source = pair.source || snapshot.source || 'dcs';
        if (changed) {
            stats.lastChangeAt = Date.now();
            logger('[portal-agent] portal actualizado: principal=' + pair.main +
                (pair.backup ? ' respaldo=' + pair.backup : '') + ' (' + snapshot.source + ')');
        }
        return changed;
    }

    function doRefresh(reason) {
        if (!refreshFn) return Promise.resolve(false);
        if (refreshing) return refreshing;
        refreshing = Promise.resolve()
            .then(function () { return refreshFn(); })
            .then(function () {
                refreshing = null;
                stats.refreshes++;
                if (reason) {
                    stats.forced++;
                    logger('[portal-agent] refresco forzado: ' + reason);
                }
                return apply(pairNow());
            }, function () {
                refreshing = null;
                return false;
            });
        return refreshing;
    }

    function probeOnce(done) {
        var pair = pairNow();
        var target = originHost(pair.main);
        if (!target) { done(false); return; }
        connect(target.host, target.port, probeTimeoutMs, function (ok) {
            if (ok) {
                failures = 0;
                stats.lastProbeOkAt = Date.now();
                done(true);
                return;
            }
            failures++;
            stats.lastProbeFailAt = Date.now();
            if (failures >= failuresToRefresh) {
                failures = 0;
                doRefresh('host publicado sin respuesta');
            }
            done(false);
        });
    }

    // Prueba de API: pide una sesión anónima al portal publicado. Si el host
    // contesta pero ya no da sesión (mudanza a medias), se fuerza el DCS.
    function httpProbeOnce(done) {
        var pair = pairNow();
        if (!pair.main) { done(false); return; }
        httpProbe(pair.main, probeTimeoutMs * 2, function (ok) {
            if (ok) {
                httpFailures = 0;
                stats.lastHttpOkAt = Date.now();
                done(true);
                return;
            }
            httpFailures++;
            stats.lastHttpFailAt = Date.now();
            if (httpFailures >= httpFailuresToRefresh) {
                httpFailures = 0;
                doRefresh('el portal publicado no dio sesión');
            }
            done(false);
        });
    }

    // Aviso desde el proxy: una petición real al portal se quedó sin respuesta.
    // Se cuentan como mucho una cada ventana para que una ráfaga de peticiones
    // fallidas no lance varios DCS seguidos.
    function noteFailure(reason) {
        var now = Date.now();
        if (now - lastFailureAt < failureWindowMs) return;
        lastFailureAt = now;
        failures++;
        if (failures >= failuresToRefresh) {
            failures = 0;
            doRefresh(reason || 'peticiones al portal sin respuesta');
        }
    }

    function start() {
        if (started) return;
        started = true;
        doRefresh();
        refreshTimer = setInterval(function () { doRefresh(); }, refreshMs);
        probeTimer = setInterval(function () { probeOnce(function () {}); }, probeMs);
        httpTimer = setInterval(function () { httpProbeOnce(function () {}); }, httpProbeMs);
        if (refreshTimer.unref) refreshTimer.unref();
        if (probeTimer.unref) probeTimer.unref();
        if (httpTimer.unref) httpTimer.unref();
    }

    function stop() {
        started = false;
        if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
        if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
        if (httpTimer) { clearInterval(httpTimer); httpTimer = null; }
    }

    return {
        start: start,
        stop: stop,
        refresh: doRefresh,
        probeOnce: probeOnce,
        httpProbeOnce: httpProbeOnce,
        noteFailure: noteFailure,
        snapshot: function () { return snapshot ? Object.assign({}, snapshot) : null; },
        status: function () { return Object.assign({}, stats, { failures: failures, started: started }); }
    };
}

module.exports = { createPortalAgent: createPortalAgent, originHost: originHost, defaultHttpProbe: defaultHttpProbe };
