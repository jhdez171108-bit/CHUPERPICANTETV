/**
 * PortalCore forwarding proxy for Xuper Web.
 *
 * Responsibilities (deliberately narrow — no business logic lives here):
 *   - Accept a fixed POST route on the same origin the frontend is served at.
 *   - Relay the request to exactly one upstream portal. The attempt chain is
 *     owned by the server: by default the two fixed recovered portals, and
 *     (when a DCS resolver is attached) the pair resolved by the real APK's
 *     N1/V1 handshake, with the fixed pair as last resort. Attempts and the
 *     fallback contract stay identical either way: network error, timeout and
 *     HTTP 502/503/504 are retried on the next portal; 401/403, any other
 *     HTTP error and any portal returnCode (e.g. portal200001) are passed
 *     through untouched — the client owns authentication decisions.
 *   - Never cache, never store, never log request bodies, credentials or
 *     identity material.
 *
 * The upstream destination is a server-side constant (or a server-resolved
 * DCS value). Requests cannot choose it, which removes SSRF as a class: only
 * TLS-verified, exact-host exchanges with operator portals are possible.
 */
'use strict';

var https = require('https');
var http = require('http');
var zlib = require('zlib');

var FALLBACK_HTTP_STATUSES = { 502: true, 503: true, 504: true };

// Same predicate as isPortalFallbackError() in xuper-web/js/api/xuper_api.js.
// Keep both lists identical; a parity test asserts it.
function isPortalFallbackStatus(status) {
    return FALLBACK_HTTP_STATUSES[status] === true;
}

function parseUpstreamOrigin(origin) {
    var match = /^https:\/\/([a-z0-9.-]+)(?::(\d+))?$/i.exec(origin || '');
    if (match) {
        return { host: match[1], port: Number(match[2] || 443), origin: origin };
    }
    // Loopback HTTP exists only for the local test harness (mock upstreams).
    // Production configuration goes through config.loadFromEnvironment(),
    // whose validate() rejects plain HTTP, so this branch cannot fire there.
    match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(origin || '');
    if (match) {
        return { host: '127.0.0.1', port: Number(match[1]), origin: origin };
    }
    throw new Error('Origen upstream inválido: ' + origin);
}

function clampError(code, message, status) {
    return { code: code, message: message, status: status || 502 };
}

function createPortalCoreProxy(config, logger, options) {
    config = config || {};
    options = options || {};
    var fixedPortals = {
        main: parseUpstreamOrigin(config.portals.main),
        backup: config.portals.backup ? parseUpstreamOrigin(config.portals.backup) : null
    };
    // Server-owned attempt chain. When the server attaches a DCS resolver
    // (options.getPortalHosts), the chain is the resolved main/backup pair,
    // with the two fixed recovered portals as last resort; otherwise it stays
    // the fixed pair. The client never provides or influences any element of
    // the chain.
    var getPortalHosts = typeof options.getPortalHosts === 'function'
        ? options.getPortalHosts
        : null;
    var knownRoutes = {};
    config.knownRoutes.forEach(function (route) { knownRoutes[route] = true; });
    var forwardedRequestHeaders = {};
    config.forwardedRequestHeaders.forEach(function (name) {
        forwardedRequestHeaders[name.toLowerCase()] = true;
    });

    function log(entry) {
        if (logger) logger(entry);
        // The default logger writes nothing. Bodies, credentials and identity
        // material never reach this function: only the fields assembled below.
    }

    function respond(res, status, headers, body) {
        var responseHeaders = {
            'cache-control': 'no-store, no-cache, must-revalidate',
            // Proxy-generated envelopes (errors) are JSON: always declare the
            // charset so no client ever infers a legacy encoding. Lowercase
            // keys so the forwarded portal value overwrites this one.
            'content-type': 'application/json;charset=utf-8'
        };
        var base = (headers && headers.base) || headers || {};
        (config.forwardedResponseHeaders || []).forEach(function (name) {
            // The portal's own content-type wins over the default.
            if (base[name]) responseHeaders[name] = base[name];
        });
        Object.keys(headers && headers.extra ? headers.extra : {}).forEach(function (name) {
            responseHeaders[name] = headers.extra[name];
        });
        // Compresión de la respuesta: los catálogos pasan de MB sin comprimir
        // a cientos de KB con gzip; el navegador lo descomprime transparente.
        var wantsGzip = /gzip/i.test(String(res.req && res.req.headers && res.req.headers['accept-encoding'] || ''));
        var contentType = '';
        for (var name in responseHeaders) {
            if (name.toLowerCase() === 'content-type') contentType = String(responseHeaders[name]);
        }
        if (wantsGzip && Buffer.isBuffer(body) && body.length >= 4096 &&
            contentType.indexOf('application/json') === 0) {
            try {
                body = zlib.gzipSync(body);
                responseHeaders['content-encoding'] = 'gzip';
                responseHeaders['vary'] = 'Accept-Encoding';
            } catch (e) { /* la respuesta sigue sin comprimir */ }
        }
        res.writeHead(status, responseHeaders);
        res.end(body);
    }

    function respondError(res, error) {
        respond(res, error.status, null, JSON.stringify({
            returnCode: String(error.status),
            errorMessage: error.message
        }));
    }

    function forwardRequest(upstream, method, path, reqHeaders, body) {
        return new Promise(function (resolve) {
            var headers = {};
            reqHeaders.forEach(function (header) {
                headers[header.name] = header.value;
            });
            var settled = false;
            function settle(result) {
                if (settled) return;
                settled = true;
                resolve(result);
            }
            var request = (upstream.port === 443 ? https : http).request({
                host: upstream.host,
                port: upstream.port,
                method: method,
                path: path,
                headers: headers,
                // One connection per relayed request; the proxy never pools.
                agent: new (upstream.port === 443 ? https : http).Agent({ keepAlive: false }),
                // TLS verification is never disabled (no rejectUnauthorized).
                servername: upstream.port === 443 ? upstream.host : undefined
            }, function (response) {
                var chunks = [];
                var received = 0;
                var oversized = false;
                response.on('data', function (chunk) {
                    received += chunk.length;
                    if (received > config.responseBodyLimitBytes) {
                        oversized = true;
                        settle({ kind: 'response_too_large', status: response.statusCode });
                        request.destroy(new Error('response_too_large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                response.on('end', function () {
                    if (oversized) return; // already settled above
                    settle({
                        kind: 'response',
                        status: response.statusCode,
                        headers: response.headers,
                        body: Buffer.concat(chunks)
                    });
                });
                response.on('error', function () {
                    // Destroy mid-stream: never relay a truncated body.
                    settle({ kind: 'network', error: 'response_stream_interrupted' });
                });
            });
            request.setTimeout(config.upstreamTimeoutMs, function () {
                settle({ kind: 'timeout', error: 'upstream_timeout' });
                request.destroy(new Error('upstream_timeout'));
            });
            request.on('error', function (error) {
                var message = error && error.message ? error.message : String(error);
                if (message === 'response_too_large') return; // already settled above
                settle({
                    kind: message === 'upstream_timeout' ? 'timeout' : 'network',
                    error: message
                });
            });
            request.end(body);
        });
    }

    // The embedded pair: what config.portals holds, labels preserved.
    function fixedChain() {
        var attempts = [{ upstream: fixedPortals.main, label: 'main' }];
        if (fixedPortals.backup) {
            attempts.push({ upstream: fixedPortals.backup, label: 'backup' });
        }
        return { attempts: attempts, source: 'fixed' };
    }

    // One chain per request. The DCS resolver caches internally (TTL +
    // single-flight), so this stays cheap while keeping the pair fresh.
    // Any unusable answer (missing hosts, invalid origin, provider error)
    // maps to the fixed chain: same behaviour as v2.a.c() returning to the
    // embedded pair when DCS yields nothing.
    function resolveChain() {
        if (!getPortalHosts) return Promise.resolve(fixedChain());
        return Promise.resolve().then(getPortalHosts).then(function (resolved) {
            try {
                var attempts = [];
                var main = resolved && resolved.main
                    ? parseUpstreamOrigin(resolved.main)
                    : null;
                if (main) attempts.push({ upstream: main, label: 'main' });
                var backup = resolved && resolved.backup && resolved.backup !== resolved.main
                    ? parseUpstreamOrigin(resolved.backup)
                    : null;
                if (backup) attempts.push({ upstream: backup, label: 'backup' });
                var chain = attempts.length ? { attempts: attempts, source: 'dcs' } : fixedChain();
                log({ route: '(chain)', source: chain.source, hasBackup: attempts.length > 1 });
                return chain;
            } catch (error) {
                // An invalid or unusable resolver answer never becomes a
                // client-controlled upstream: the fixed pair serves instead.
                log({ route: '(chain)', source: 'fixed', hasBackup: fixedPortals.backup ? 1 : 0, error: 'invalid_chain' });
                return fixedChain();
            }
        }, function () {
            return fixedChain();
        });
    }

    function tryPortal(attempt, method, path, reqHeaders, body) {
        var started = Date.now();
        return forwardRequest(attempt.upstream, method, path, reqHeaders, body).then(function (result) {
            result.portal = attempt.label;
            result.ms = Date.now() - started;
            return result;
        });
    }

    function handle(req, res) {
        // 1. Method: every recovered PortalCore contract is a POST.
        if (req.method !== 'POST') {
            respondError(res, clampError('method_not_allowed', 'Método no permitido: solo POST.', 405));
            return;
        }

        // 2. Path: exact origin-form match against the recovered contract
        //    list. Absolute-form URLs, encoded traversal and query strings
        //    never match, so the client cannot smuggle a destination.
        var path = String(req.url || '');
        if (path.indexOf('/') !== 0 || path.indexOf('?') >= 0 || !knownRoutes[path]) {
            respondError(res, clampError('route_not_allowed', 'Ruta no permitida por el contrato PortalCore.', 404));
            return;
        }

        // 3. Request body with a hard ceiling; oversized uploads are killed
        //    before any upstream contact.
        var received = [];
        var receivedBytes = 0;
        var aborted = false;
        var sent = false;
        function finish(fn, value) {
            if (sent) return;
            sent = true;
            fn(value);
        }
        req.on('data', function (chunk) {
            receivedBytes += chunk.length;
            if (receivedBytes > config.requestBodyLimitBytes) {
                aborted = true;
                received = [];
                respondError(res, clampError('request_too_large', 'Cuerpo de solicitud demasiado grande.', 413));
                finish(function () {}, null);
                req.removeAllListeners('data');
            } else if (!sent) {
                received.push(chunk);
            }
        });
        req.on('error', function () { /* client went away; nothing to relay */ });
        req.on('end', function () {
            if (sent) return;
            var body = Buffer.concat(received);

            var reqHeaders = [];
            var seen = req.headers || {};
            (config.forwardedRequestHeaders || []).forEach(function (name) {
                var value = seen[name];
                if (value !== undefined) {
                    reqHeaders.push({ name: name, value: String(value) });
                }
            });

            var chainStart = resolveChain();
            function run(index, chain) {
                var attempt = chain.attempts[index];
                tryPortal(attempt, req.method, path, reqHeaders, body).then(function (result) {
                    log({
                        route: path,
                        portal: attempt.label,
                        source: chain.source,
                        status: result.kind === 'network' || result.kind === 'timeout'
                            ? 0 : result.status,
                        ms: result.ms,
                        bytes: result.body ? result.body.length : 0
                    });
                    if (result.kind === 'response_too_large') {
                        // A truncated relay would corrupt the envelope; report
                        // the failure instead of forwarding partial bytes.
                        respondError(res, clampError(
                            'response_too_large',
                            'Respuesta del portal demasiado grande.',
                            502
                        ));
                        return;
                    }
                    if (result.kind === 'network' || result.kind === 'timeout' ||
                        isPortalFallbackStatus(result.status)) {
                        if (index + 1 < chain.attempts.length) {
                            return run(index + 1, chain);
                        }
                        // All upstreams exhausted: report the representative
                        // failure. status passthrough for 5xx-family, 502 for
                        // connectivity faults.
                        var status = result.kind === 'network' || result.kind === 'timeout'
                            ? 502 : result.status;
                        respondError(res, clampError(
                            'portal_unreachable_in_proxy',
                            'El proxy no pudo retransmitir la petición al portal (' +
                            (result.kind || ('HTTP ' + status)) + ').',
                            status
                        ));
                        return;
                    }
                    var extra = {
                        'X-Xuper-Portal': attempt.label,
                        'X-Xuper-Attempts': String(index + 1),
                        'X-Xuper-Portal-Source': chain.source
                    };
                    respond(res, result.status, {
                        base: result.headers,
                        extra: extra
                    }, result.body);
                });
            }
            function runChain(chain) {
                if (!chain || !chain.attempts || !chain.attempts.length) {
                    respondError(res, clampError(
                        'portal_unreachable_in_proxy',
                        'El proxy no pudo resolver el portal destino.',
                        502
                    ));
                    return;
                }
                run(0, chain);
            }
            // The chain resolution starts inside the guarded launch so there
            // is exactly one response path per request even if the DCS
            // resolver takes time or fails.
            finish(function () {
                chainStart.then(runChain, function () {
                    runChain({ attempts: [], source: 'fixed' });
                });
            }, null);
        });
        if (aborted) finish(function () {}, null);
    }

    return {
        handle: handle,
        isPortalFallbackStatus: isPortalFallbackStatus
    };
}

module.exports = {
    createPortalCoreProxy: createPortalCoreProxy,
    isPortalFallbackStatus: isPortalFallbackStatus
};
