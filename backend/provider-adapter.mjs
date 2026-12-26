/**
 * Adaptador de reproducción para fuentes LIVE autorizadas.
 *
 * Configure AUTHORIZED_LIVE_STREAMS_JSON como JSON en el entorno del servidor:
 * {"codigo_del_canal":"https://host-autorizado.example/live.m3u8"}
 *
 * No implementa autenticación privada, suplantación de dispositivos,
 * extracción de licencias ni renovación de sesiones de terceros.
 */
function isPublicHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    const ipLiteral = host.replace(/^\\[|\\]$/g, '');
    if (/^[0-9.]+$/.test(ipLiteral) || ipLiteral.includes(':')) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
    const private172 = host.match(/^172\.(\d+)\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return false;
    return true;
  } catch {
    return false;
  }
}

function readAuthorizedMap() {
  const raw = process.env.AUTHORIZED_LIVE_STREAMS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    console.error('[CHUPERPICANTETV] AUTHORIZED_LIVE_STREAMS_JSON no contiene JSON válido.');
    return {};
  }
}

export async function resolveAuthorizedLiveStream(channel) {
  const entry = readAuthorizedMap()[channel.code];
  const candidate = typeof entry === 'string' ? { url: entry } : entry;
  if (!candidate || !isPublicHttpsUrl(candidate.url)) return [];
  return [{
    title: typeof candidate.title === 'string' && candidate.title.trim()
      ? candidate.title.trim().slice(0, 120)
      : 'TV en vivo',
    url: candidate.url,
    behaviorHints: { notWebReady: false }
  }];
}
