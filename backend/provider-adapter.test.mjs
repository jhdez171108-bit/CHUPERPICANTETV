import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAuthorizedLiveStream } from './provider-adapter.mjs';

test('returns no streams when no authorized source is configured', async () => {
  delete process.env.AUTHORIZED_LIVE_STREAMS_JSON;
  assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), []);
});

test('returns configured HTTPS source for matching channel', async () => {
  process.env.AUTHORIZED_LIVE_STREAMS_JSON = JSON.stringify({
    demo: { url: 'https://media.example/live.m3u8', title: 'Demo HD' }
  });
  assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), [{
    title: 'Demo HD',
    url: 'https://media.example/live.m3u8',
    behaviorHints: { notWebReady: false }
  }]);
});

test('rejects non-HTTPS, embedded credentials and local destinations', async () => {
  for (const url of [
    'http://media.example/live.m3u8',
    'https://user:pass@media.example/live.m3u8',
    'https://localhost/live.m3u8',
    'https://192.168.1.10/live.m3u8',
    'https://10.0.0.2/live.m3u8'
  ]) {
    process.env.AUTHORIZED_LIVE_STREAMS_JSON = JSON.stringify({ demo: url });
    assert.deepEqual(await resolveAuthorizedLiveStream({ code: 'demo' }), [], url);
  }
  delete process.env.AUTHORIZED_LIVE_STREAMS_JSON;
});
