import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPortalAgent, originHost } = require('../xuper-proxy/portal-agent.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 15));

test('portal-agent: originHost extrae host y puerto del origen', () => {
  assert.deepEqual(originHost('https://eajmnp.hcgv1dt8.com'), { host: 'eajmnp.hcgv1dt8.com', port: 443 });
  assert.deepEqual(originHost('https://host.example:8443/'), { host: 'host.example', port: 8443 });
  assert.equal(originHost('no-es-url'), null);
});

test('portal-agent: el refresco actualiza el snapshot y avisa una sola vez del cambio', async () => {
  const pair = { main: 'https://viejo.example', backup: 'https://respaldo.example', source: 'dcs' };
  let refreshes = 0;
  const lines = [];
  const snapshot = { main: 'https://inicial.example', backup: '', source: 'fixed' };
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => pair,
    snapshot,
    logger: line => lines.push(line),
    refreshMs: 100000,
    probeMs: 100000
  });
  agent.start();
  await tick();
  agent.stop();
  assert.equal(refreshes, 1);
  assert.equal(snapshot.main, 'https://viejo.example');
  assert.equal(snapshot.backup, 'https://respaldo.example');
  assert.match(lines.join('\n'), /portal actualizado/);
  await agent.refresh();
  assert.equal((lines.join('\n').match(/portal actualizado/g) || []).length, 1);
});

test('portal-agent: dos sondeos fallidos seguidos fuerzan refresco inmediato', async () => {
  let refreshes = 0;
  const snapshot = { main: 'https://a.example', backup: '', source: 'dcs' };
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot,
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    connect: (host, port, timeoutMs, done) => done(false),
    failuresToRefresh: 2
  });
  assert.equal(await new Promise(resolve => agent.probeOnce(resolve)), false);
  await tick();
  assert.equal(refreshes, 0);
  assert.equal(await new Promise(resolve => agent.probeOnce(resolve)), false);
  await tick();
  assert.equal(refreshes, 1);
});

test('portal-agent: un sondeo correcto reinicia el contador de fallos', async () => {
  let refreshes = 0;
  let alive = false;
  const snapshot = { main: 'https://a.example', backup: '', source: 'dcs' };
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot,
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    connect: (host, port, timeoutMs, done) => done(alive),
    failuresToRefresh: 2
  });
  await new Promise(resolve => agent.probeOnce(resolve));
  alive = true;
  await new Promise(resolve => agent.probeOnce(resolve));
  alive = false;
  await new Promise(resolve => agent.probeOnce(resolve));
  await tick();
  assert.equal(refreshes, 0);
});

test('portal-agent: dos sondeos HTTP fallidos de la API del portal fuerzan refresco', async () => {
  let refreshes = 0;
  const snapshot = { main: 'https://a.example', backup: '', source: 'dcs' };
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot,
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    httpProbeMs: 100000,
    httpProbe: (origin, timeoutMs, done) => done(false),
    httpFailuresToRefresh: 2
  });
  assert.equal(await new Promise(resolve => agent.httpProbeOnce(resolve)), false);
  await tick();
  assert.equal(refreshes, 0);
  assert.equal(await new Promise(resolve => agent.httpProbeOnce(resolve)), false);
  await tick();
  assert.equal(refreshes, 1);
});

test('portal-agent: un sondeo HTTP correcto reinicia el contador', async () => {
  let refreshes = 0;
  let alive = false;
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot: { main: 'https://a.example', backup: '', source: 'dcs' },
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    httpProbeMs: 100000,
    httpProbe: (origin, timeoutMs, done) => done(alive),
    httpFailuresToRefresh: 2
  });
  await new Promise(resolve => agent.httpProbeOnce(resolve));
  alive = true;
  await new Promise(resolve => agent.httpProbeOnce(resolve));
  alive = false;
  await new Promise(resolve => agent.httpProbeOnce(resolve));
  await tick();
  assert.equal(refreshes, 0);
});

test('portal-agent: las peticiones fallidas del proxy avisan al agente y fuerzan refresco', async () => {
  let refreshes = 0;
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot: { main: 'https://a.example', backup: '', source: 'dcs' },
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    httpProbeMs: 100000,
    failureWindowMs: 1,
    failuresToRefresh: 2
  });
  agent.noteFailure();
  await tick();
  assert.equal(refreshes, 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  agent.noteFailure();
  await tick();
  assert.equal(refreshes, 1);
});

test('portal-agent: una rafaga de fallos cuenta como uno solo (no lanza varios DCS)', async () => {
  let refreshes = 0;
  const agent = createPortalAgent({
    refresh: async () => { refreshes++; },
    current: () => ({ main: 'https://a.example', backup: '', source: 'dcs' }),
    snapshot: { main: 'https://a.example', backup: '', source: 'dcs' },
    logger: () => {},
    refreshMs: 100000,
    probeMs: 100000,
    httpProbeMs: 100000,
    failureWindowMs: 1000,
    failuresToRefresh: 2
  });
  for (let i = 0; i < 20; i++) agent.noteFailure();
  await tick();
  assert.equal(refreshes, 0);
});
