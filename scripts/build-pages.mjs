import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const input = path.join(root, 'data', 'channels.json');
const output = path.join(root, 'site');
const base = 'https://jhdez171108-bit.github.io/CHUPERPICANTETV';

const urlFile = path.join(root, 'addon-url.txt');
const addonUrl = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8').trim() : '';

if (!fs.existsSync(input)) throw new Error('Falta data/channels.json');
const channels = JSON.parse(fs.readFileSync(input, 'utf8'));
if (!Array.isArray(channels) || channels.length === 0) {
  throw new Error('El catálogo está vacío. Sube data/channels.json generado desde catalogo-live-clean.json.');
}
for (const c of channels) {
  if (!c || typeof c.code !== 'string' || typeof c.name !== 'string') {
    throw new Error('Registro de canal inválido: se requieren code y name.');
  }
  if (Object.keys(c).some(k => ['license','playCode','token','password','cookie','session'].includes(k))) {
    throw new Error('Se detectaron campos sensibles; no se publicará el catálogo.');
  }
}

fs.rmSync(output, { recursive: true, force: true });
function writeJson(rel, value) {
  const file = path.join(output, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
function makeId(code) {
  return 'chuperpicante_' + code.replace(/[^A-Za-z0-9_-]/g, '_');
}

const metas = channels.map(c => ({
  id: makeId(c.code),
  type: 'tv',
  name: c.name,
  ...(typeof c.logo === 'string' && c.logo.startsWith('https://') ? { poster: c.logo } : {}),
  description: 'Canal de televisión en vivo'
}));
const manifest = {
  id: 'com.chuperpicantetv.live',
  version: '1.1.1',
  name: 'CHUPERPICANTETV',
  description: 'Televisión en vivo. Catálogo de canales.',
  logo: base + '/logo.svg',
  resources: ['catalog', 'meta', 'stream'],
  types: ['tv'],
  idPrefixes: ['chuperpicante_'],
  catalogs: [{ type: 'tv', id: 'chuperpicantetv_live', name: 'CHUPERPICANTETV · TV en vivo' }]
};

writeJson('manifest.json', manifest);
writeJson('catalog/tv/chuperpicantetv_live.json', { metas });
for (const meta of metas) {
  writeJson(`meta/tv/${meta.id}.json`, { meta });
  // No se inventan URLs de reproducción: la fuente requiere resolver sesiones,
  // licencias y firmas mediante el servidor Xuper, que Pages no ejecuta.
  writeJson(`stream/tv/${meta.id}.json`, { streams: [] });
}
fs.writeFileSync(path.join(output, 'logo.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#101010"/><path d="M110 150h292v58H110zm0 77h292v58H110zm0 77h190v58H110z" fill="#d5ae55"/><text x="256" y="425" text-anchor="middle" font-family="Arial,sans-serif" font-size="42" font-weight="bold" fill="#fff">CHUPER</text></svg>');
fs.writeFileSync(path.join(output, 'index.html'),
  `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CHUPERPICANTETV · Addon</title><meta name="description" content="Catálogo de televisión en vivo de CHUPERPICANTETV.">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at top,#28200f 0,#090909 55%);color:#f5f2e9;font:16px system-ui;min-height:100vh;display:grid;place-items:center;padding:24px}
main{width:min(760px,100%);border:1px solid #8d7138;border-radius:24px;padding:clamp(24px,5vw,48px);background:linear-gradient(145deg,#191919,#0d0d0d);box-shadow:0 24px 80px #0009}
.brand{color:#d8b45e;letter-spacing:.16em;font-size:.8rem;font-weight:800}h1{font-size:clamp(2rem,7vw,3.5rem);margin:.5rem 0;color:#f4dfaa}p{line-height:1.65;color:#c9c4b8}.count{font-size:2.6rem;font-weight:800;color:#e4c16d}.actions{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0}.btn{display:inline-block;padding:13px 19px;border-radius:12px;text-decoration:none;font-weight:700}.primary{background:#d7b45f;color:#15120b}.secondary{border:1px solid #78643b;color:#f1d99c}.notice{border-left:3px solid #d7b45f;padding:12px 16px;background:#d7b45f12;color:#e6d7b2;border-radius:8px;font-size:.92rem}.small{font-size:.82rem;color:#918b7e}
</style></head><body><main>
<div class="brand">ADDON INDEPENDIENTE · TV EN VIVO</div><h1>CHUPERPICANTETV</h1>
<p>Catálogo de canales de televisión para clientes compatibles con el protocolo Stremio.</p>
<div class="count">${metas.length}</div><p>canales en el catálogo público</p>
<div class="actions"><a class="btn primary" href="./manifest.json">Abrir manifiesto</a><a class="btn secondary" href="./catalog/tv/chuperpicantetv_live.json">Ver catálogo JSON</a></div>
${addonUrl ? `<div class="notice"><strong>URL actual del addon:</strong> <code>${addonUrl}/manifest.json</code></div>` : ''}
<div class="notice"><strong>Estado:</strong> catálogo publicado para pruebas de instalación. La reproducción en vivo todavía no está habilitada en GitHub Pages: los streams requieren un servicio de reproducción autorizado que Pages no puede ejecutar.</div>
<p class="small">No se publican sesiones, licencias, tokens ni direcciones firmadas del proveedor.</p>
</main></body></html>`);
if (addonUrl) fs.writeFileSync(path.join(output, 'addon-url.txt'), addonUrl + '\n');
fs.writeFileSync(path.join(output, '.nojekyll'), '');
console.log(`Catálogo generado: ${metas.length} canales; streams reproducibles: 0 (proxy servidor pendiente).`);
