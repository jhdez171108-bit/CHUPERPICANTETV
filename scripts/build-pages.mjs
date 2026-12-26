import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const input = path.join(root, 'data', 'channels.json');
const output = path.join(root, 'site');
const base = 'https://jhdez171108-bit.github.io/CHUPERPICANTETV';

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
  version: '1.0.1',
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
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CHUPERPICANTETV</title><style>body{margin:0;background:#090909;color:#f4f4f4;font:16px system-ui;display:grid;min-height:100vh;place-items:center}.box{max-width:720px;padding:32px;border:1px solid #80652d;border-radius:18px;background:#151515}h1{color:#d7b35b;letter-spacing:.08em}a{color:#e5c878}</style><main class="box"><h1>CHUPERPICANTETV</h1><p>Addon Stremio dedicado a televisión en vivo.</p><p>Canales en catálogo: <b>${metas.length}</b></p><p>Manifiesto: <a href="./manifest.json">manifest.json</a></p><p>La reproducción se activará al integrar un servicio autorizado para gestionar sesiones y firmas de la fuente.</p></main></html>`);
fs.writeFileSync(path.join(output, '.nojekyll'), '');
console.log(`Catálogo generado: ${metas.length} canales; streams reproducibles: 0 (proxy servidor pendiente).`);
