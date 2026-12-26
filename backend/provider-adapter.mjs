/**
 * Authorized provider adapter contract.
 *
 * Implement this function only with the provider's documented, authorized
 * playback API. Keep API credentials in the hosting platform's secret
 * environment variables. Never commit credentials or return stale captured
 * licenses, device identities, or session tokens.
 *
 * Return a Stremio streams array, for example:
 * [{ title: 'Live', url: 'https://provider.example/authorized/live.m3u8' }]
 * Return [] when the channel is unavailable or authorization is missing.
 */
export async function resolveAuthorizedLiveStream(channel) {
  // Intentionally unconfigured: no playback URL is fabricated.
  // Add the official provider API integration here after its supported
  // authentication and playback contract is available.
  void channel;
  return [];
}
