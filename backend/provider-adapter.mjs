/**
 * Adaptador de reproducción para proveedores LIVE autorizados.
 *
 * Modo A: AUTHORIZED_LIVE_STREAMS_JSON contiene URLs HTTPS expresamente
 * autorizadas por el operador.
 *
 * Modo B: XUPER_AUTHORIZED_RESOLVER_URL apunta a un endpoint oficial/propio
 * autorizado que resuelve un código de canal. La clave XUPER_RESOLVER_API_KEY
 * se mantiene exclusivamente en el entorno del backend. El resolver responde
 * {"streams":[{"url":"https://...","title":"..."}]}.
 *
 * No implementa ni suplanta la identidad privada del cliente Xuper.
 */
const MAX_RESPONSE_BYTES = 64 * 1024;
const RESOLVER_TIMEOUT_MS = 8000;

function isPublicHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (/^[0-9.]+$/.test(host) || host.includes(':')) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
    const private172 = host.match(/^172\.(\d+)\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return false;
    return true;
  } catch { return false; }
}

function normalizeStreams(value) {
  const rows = Array.isArray(value) ? value : [];
  return rows.slice(0, 4).filter(row => row && isPublicHttpsUrl(row.url)).map(row => ({
    title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 120) : 'TV en vivo',
    url: row.url,
    behaviorHints: { notWebReady: false }
  }));
}

async function resolveRemote(channel) {
  const endpoint = process.env.XUPER_AUTHORIZED_RESOLVER_URL;
  const apiKey = process.env.XUPER_RESOLVER_API_KEY;
  if (!endpoint || !apiKey || !isPublicHttpsUrl(endpoint)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVER_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({ channelCode: channel.code })
    });
    if (!response.ok) return [];
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return [];
    const payload = JSON.parse(text);
    return normalizeStreams(payload.streams);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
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
  if (process.env.XUPER_AUTHORIZED_RESOLVER_URL && process.env.XUPER_RESOLVER_API_KEY) {
    const remote = await resolveRemote(channel);
    if (remote.length) return remote;
  }
  const entry = readAuthorizedMap()[channel.code];
  const candidate = typeof entry === 'string' ? { url: entry } : entry;
  return normalizeStreams(candidate ? [candidate] : []);
}
