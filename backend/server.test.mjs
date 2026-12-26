import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('HTTP Stremio endpoints expose manifest, catalog, metadata and empty safe streams', async t => {
  const port = await freePort();
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ADDON_BASE_URL: '' },
    stdio: 'ignore'
  });
  t.after(() => child.kill('SIGTERM'));

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(base + '/health');
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'backend should start');

  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.channelCount, 1034);

  const manifestResponse = await fetch(base + '/manifest.json');
  assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  const manifest = await manifestResponse.json();
  assert.equal(manifest.id, 'com.chuperpicantetv.live');
  assert.deepEqual(manifest.types, ['tv']);

  const catalog = await (await fetch(base + '/catalog/tv/chuperpicantetv_live.json')).json();
  assert.equal(catalog.metas.length, 1034);
  const first = catalog.metas[0];
  assert.equal(first.type, 'tv');

  const meta = await (await fetch(base + `/meta/tv/${encodeURIComponent(first.id)}.json`)).json();
  assert.equal(meta.meta.id, first.id);

  const stream = await (await fetch(base + `/stream/tv/${encodeURIComponent(first.id)}.json`)).json();
  assert.deepEqual(stream.streams, []);
});
