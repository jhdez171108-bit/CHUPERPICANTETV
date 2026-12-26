import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAuthorizedLiveStream } from './provider-adapter.mjs';

const originalFetch = globalThis.fetch;
const envKeys = ['AUTHORIZED_LIVE_STREAMS_JSON', 'XUPER_AUTHORIZED_RESOLVER_URL', 'XUPER_RESOLVER_API_KEY'];
const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
});

test('returns no streams when no authorized source is configured', async () => {
  for (const key of envKeys) delete process.env[key];
  assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), []);
});

test('returns configured HTTPS source for matching channel', async () => {
  delete process.env.XUPER_AUTHORIZED_RESOLVER_URL;
  delete process.env.XUPER_RESOLVER_API_KEY;
  process.env.AUTHORIZED_LIVE_STREAMS_JSON = JSON.stringify({ demo: { url: 'https://media.example/live.m3u8', title: 'Demo HD' } });
  assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), [{ title: 'Demo HD', url: 'https://media.example/live.m3u8', behaviorHints: { notWebReady: false } }]);
});

test('rejects HTTP, embedded credentials and local destinations', async () => {
  delete process.env.XUPER_AUTHORIZED_RESOLVER_URL;
  delete process.env.XUPER_RESOLVER_API_KEY;
  for (const url of ['http://media.example/live.m3u8', 'https://user:pass@media.example/live.m3u8', 'https://localhost/live.m3u8', 'https://192.168.1.10/live.m3u8', 'https://10.0.0.2/live.m3u8']) {
    process.env.AUTHORIZED_LIVE_STREAMS_JSON = JSON.stringify({ demo: url });
    assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), [], url);
  }
});

test('calls an authorized resolver with channel code and server-side bearer key', async () => {
  process.env.XUPER_AUTHORIZED_RESOLVER_URL = 'https://resolver.example/v1/live/resolve';
  process.env.XUPER_RESOLVER_API_KEY = 'test-only-secret';
  delete process.env.AUTHORIZED_LIVE_STREAMS_JSON;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ streams: [{ url: 'https://media.example/channel/index.m3u8', title: 'Canal real' }] }), { status: 200 });
  };
  const streams = await resolveAuthorizedLiveStream({ code: 'cyx_ABC' });
  assert.equal(request.url, 'https://resolver.example/v1/live/resolve');
  assert.equal(request.options.headers.authorization, 'Bearer test-only-secret');
  assert.deepEqual(JSON.parse(request.options.body), { channelCode: 'cyx_ABC' });
  assert.equal(streams[0].url, 'https://media.example/channel/index.m3u8');
});

test('does not return unsafe resolver URLs or follow redirects', async () => {
  process.env.XUPER_AUTHORIZED_RESOLVER_URL = 'https://resolver.example/v1/live/resolve';
  process.env.XUPER_RESOLVER_API_KEY = 'test-only-secret';
  globalThis.fetch = async () => new Response(JSON.stringify({ streams: [{ url: 'http://media.example/a.m3u8' }, { url: 'https://user:pass@media.example/b.m3u8' }] }), { status: 200 });
  assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'cyx_ABC' }), []);
});
