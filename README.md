# CHUPERPICANTETV

Addon Stremio de **TV en vivo, películas y series** con reproducción real a través del proxy Xuper (`xuper-proxy/`).

## Arquitectura

- `backend/xuper-addon.mjs`: servidor del addon (protocolo Stremio) y proxy inverso de `/xuper/*`. Arranca solo el proxy Xuper (`xuper-proxy/server.js`) en `127.0.0.1:8788` y le pide la señal, las licencias y los CDN en memoria.
- `xuper-proxy/` + `tools/region-dumped/`: proxy PortalCore/Portal Xuper (catálogo, licencias live, VOD, firmador HLS, portadas).
- `.github/workflows/xuper-addon.yml`: mantiene el addon público 24/7 desde GitHub Actions (runner + túnel HTTPS), sin PC ni Render.
- `.github/workflows/pages.yml`: publica en GitHub Pages solo un catálogo estático (sin reproducción).

Cadena de reproducción resuelta por el addon:

1. **TV**: `v4/startPlayLive` → señal `{playCode, license}` → `v14/getSlbInfo` → CDN live → `POST /xuper/live/openstream` → URL `.../xuper/live/<sid>/playlist.m3u8` firmada por petición.
2. **Películas / series**: `v10/startPlayVOD` → pistas → `v14/getSlbInfo` (CDN VOD) → copias `{base}/vod/{contentId}_media.{ext}` → `POST /xuper/vod/openstream` (copia directa o HLS por rangos).
3. Los tokens del CDN están atados a la IP del proceso, por eso el addon devuelve URLs de su propio `/xuper/...` y retransmite las peticiones al firmador local (misma IP).

## Puesta en marcha (todo en GitHub)

1. Sube este repositorio a `main`. Los workflows se despliegan solos.
2. (Recomendado) URL fija con Cloudflare Tunnel, sin comprar nada extra si ya tienes un dominio en Cloudflare:
   - Panel de Cloudflare → **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**.
   - Copia el **token** y guárdalo en GitHub: *Settings → Secrets and variables → Actions → New repository secret* con el nombre `CLOUDFLARE_TUNNEL_TOKEN`.
   - En el túnel: **Public hostname** → `xuper.tudominio.com` → servicio **HTTP** → `localhost:8787`.
   - Opcional: secreto `ADDON_PUBLIC_URL` = `https://xuper.tudominio.com` para que el workflow compruebe el manifiesto.
   - Alternativa sin dominio propio: cuenta gratuita de ngrok → secreto `NGROK_AUTHTOKEN` (y opcional `NGROK_DOMAIN` = tu dominio de desarrollo asignado, p. ej. `mi-addon.ngrok-free.app`). Ojo: el plan gratuito de ngrok mide 1 GB de tráfico y 20 000 peticiones al mes (≈ 1,5 h de vídeo), así que sirve para probar o uso muy ligero; el túnel de Cloudflare no mide tráfico.
3. En GitHub → **Actions → Xuper Addon 24/7 → Run workflow**. El job queda activo ~5 h 33 min; el cron (`0 */5 * * *`) encola el siguiente job y toma el relevo sin cortes.
4. En Stremio: **Addons → Install from URL →** `https://<tu-host>/manifest.json`.

Sin secretos de túnel el workflow usa un túnel rápido de Cloudflare: funciona, pero la URL cambia en cada relevo (solo para pruebas; en el log del job aparece la URL).

### Créditos de GitHub Actions

Repositorio público = minutos gratuitos y sin límite en runners estándar. Un job 24/7 consume ~288 min/día de cuota gratuita.

## Uso local

```bash
node backend/xuper-addon.mjs
# addon en http://127.0.0.1:8787/manifest.json  (proxy Xuper interno en 127.0.0.1:8788)
```

Variables: `PORT` (8787), `HOST` (0.0.0.0), `XUPER_PROXY_PORT` (8788, puerto interno del proxy), `ADDON_BASE_URL` (opcional; si falta se deduce del `Host` de la petición), `XUPER_UPSTREAM_URL` (opcional; proxy ya arrancado aparte), `XUPER_ADDON_NO_PROXY=1` (no lanzar el proxy hijo).

`backend/server.mjs` sigue siendo el addon mínimo (solo TV, streams estáticos autorizados) que usan los tests anteriores.

## Endpoints del addon

- `GET /manifest.json`
- `GET /catalog/tv/chuperpicantetv_live.json` (+ `search=`, `skip=`)
- `GET /catalog/movie/chuperpicantetv_peliculas.json` (+ `genre=`, `search=`, `skip=`)
- `GET /catalog/series/chuperpicantetv_series.json` (+ `genre=`, `search=`, `skip=`)
- `GET /meta/{tv|movie|series}/<id>.json`
- `GET /stream/{tv|movie|series}/<id>.json`
- `GET /xuper/image?url=<póster>&w=&h=` (portadas), `GET /xuper/live/<sid>/playlist.m3u8`, `GET /xuper/vod/<sid>/index.m3u8`, `GET /xuper/vod/<sid>/s/<copia>`
- `GET /health`

Identificadores: `chuperpicante_<code>` (canales), `chupervod_m_<contentId>` (películas), `chupervod_s_<contentId>` y `chupervod_s_<contentId>:<temporada>:<episodio>` (series).

## Estado funcional

- Requiere el proxy Xuper vivo (licencias, sesión y CDN en memoria). El job de Actions lo mantiene y se reinicia cada ~5 h 33 min; las URLs de stream abiertas antes del reinicio dejan de servir y Stremio pide una nueva al pulsar reproducir.
- El VOD del portal es TS/H.265: el addon lo sirve como HLS (`index.m3u8` por rangos). El reproductor debe soportar HEVC (Stremio de escritorio/móvil/TV; el navegador web depende del códec del sistema).
- El catálogo de TV sale de `data/channels.json` (1034 canales públicos). Los catálogos VOD salen de la pestaña Películas/Series del portal (listado «All» y filas por género/búsqueda).
- El ZIP original de Xuper pedía permanecer privado; ahora el proxy y los catálogos de respaldo viven en el repo (`xuper-proxy/`, `tools/region-dumped/`), sin tokens ni licencias guardadas.

## Desarrollo

Requisitos: Node.js 20 o superior.

```bash
node --test backend/*.test.mjs
node scripts/build-pages.mjs
```

Documentación técnica: `docs/XUPER_STREMIO_INTEGRATION.md`, `xuper-proxy/README.md`.
