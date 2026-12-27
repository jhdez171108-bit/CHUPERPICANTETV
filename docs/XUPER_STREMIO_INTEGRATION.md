# Integración Xuper → Stremio

## Contexto: el complemento Xuper para Kino

El complemento público Xuper para Kino (`xuper-plugin/kino-plugin-xuper`) no es un addon Stremio convencional: su cliente se ejecuta dentro del runtime de Kino y depende de capacidades de ese runtime (identidad Telegram/Kino, almacenamiento propio y permisos declarados en el manifiesto del plugin).

Stremio, en cambio, solicita por HTTP el manifiesto y los recursos `catalog`, `meta` y `stream`; no ejecuta JavaScript de plugins. Referencias:
- https://stremio.github.io/stremio-addon-sdk/
- https://stremio.github.io/stremio-addon-sdk/api/responses/manifest.html

Por eso la vía para Stremio es un backend HTTP propio que reproduzca la cadena que hace el cliente web Xuper (`xuper-web/js/app.js` + `js/api/xuper_api.js`) contra la API local del proxy (`xuper-proxy/local-portal.js`).

## Implementación 2.0 (reproducción real)

`backend/xuper-addon.mjs` es un único proceso público:

```
Stremio ──HTTPS──► addon (backend/xuper-addon.mjs, :8787)
                     │  /manifest.json, /catalog, /meta, /stream
                     │  /xuper/*  (proxy inverso de playlists, segmentos y portadas)
                     ▼
                   xuper-proxy/server.js (:8788, hijo, solo 127.0.0.1)
                     │  API PortalCore local + firmador live/vod
                     ▼
                   portal Xuper (licencias, CDN, catálogo VOD)
```

### Cadena TV en vivo

1. `POST /api/portalCore/v8/active` → sesión local `{userId, userToken, portalCode}`.
2. `POST /api/portalCore/v4/startPlayLive {columnId: 76182, channelCode}` → `liveAddressList[]`.
3. Se elige una señal `{playCode, license}` (primera completa; si no, primera licencia con el primer `playCode`).
4. `POST /api/portalCore/v14/getSlbInfo {liveCodeList:[channelCode]}` → CDN `tag:"live"` con URL `sign_type=cfl` → `cdns: [{host, scheme, authBase}]`.
5. `POST /xuper/live/openstream` → `{url: "/xuper/live/<sid>/playlist.m3u8"}`.
6. Stremio/Tavo TV recibe la URL estable `https://<host>/xuper/live/ch/<code>/playlist.m3u8`; el addon la resuelve a la sesión vigente del canal (y abre otra si el firmador ya no la tiene, p. ej. tras un reinicio) y devuelve el playlist reescrito. Los segmentos van por `https://<host>/xuper/live/<sid>/s/<url b64>` y el addon los reenvía al firmador (misma IP que pidió el token).
7. El firmador sanea el playlist de vivo: `#EXT-X-TARGETDURATION` nunca menor que el `#EXTINF` más largo, sin `#EXT-SEGMENT` ni `#EXT-X-ALLOW-CACHE`, `Content-Length` en el playlist y en los segmentos, CDN preferido por sesión (no se reintenta en cada refresco el CDN que responde 404) y `#EXT-X-MEDIA-SEQUENCE` siempre creciente aunque cambie el CDN.

### Cadena VOD (películas y series)

1. `POST /api/portalCore/v10/startPlayVOD {contentId, seriesContentId}` → pistas en `episodeList[0].totalMovieList[].movieList[]`.
2. Se ordenan las pistas (h264 y mp4 primero).
3. `POST /api/portalCore/v14/getSlbInfo {liveCodeList:["masnew_live"]}` → CDN `tag:"vod"` con auth `tag:"free"` y `sign_type=cfl`.
4. Copias `{main_addr|spared_addr}/vod/{contentId}_media.{ext}` → `POST /xuper/vod/openstream`.
   - Primero copia directa (`hls:false`); si el borde solo tiene TS/H.265 responde 422 y se reintenta con `hls:true`.
   - Resultado: `.../xuper/vod/<sid>/index.m3u8` (HLS clásico: playlist VERSION 3 con segmentos `.ts` individuales `seg/<n>.ts` alineados a paquetes de 188 bytes, apto para Roku/Tavo TV y cualquier reproductor nativo), `.../xuper/vod/<sid>/range.m3u8` (TS troceado por `#EXT-X-BYTERANGE`, para hls.js) o `.../xuper/vod/<sid>/s/<copia>` (mp4 progresivo con `Range`).
5. En series: `seriesContentId` es la temporada y `contentId` es el episodio. La ficha de temporada se pide con `v4/getItemData type:"0"` y sus episodios salen en `simpleProgramList[]`; las temporadas hermanas en `sameSeasonSeriesList[]`.

### Catálogos y metadatos

- TV: `data/channels.json` (1,034 canales públicos) → `chuperpicante_<code>`.
- Películas: `getNextColumns {columnCode:"masnew_movies"}` → fila `All` → `v3/getShelveData` paginado → filtro `contentType:"movie"` → `chupervod_m_<contentId>`.
- Series: igual con `masnew_series`, fila `All`, filtro `contentType:"teleplay"` → `chupervod_s_<contentId>`.
- `genre=<fila>` elige otra fila de la pestaña; `search=` usa `v3/searchByName`.
- `v4/getItemData` da la ficha: película (`type:"1"`) o temporada de serie (`type:"0"`) con `simpleProgramList` y `sameSeasonSeriesList`.
- Pósters: `/xuper/image?url=<póster>&w=&h=` (recodificado/caché del proxy).

### Despliegue sin PC ni Render

`.github/workflows/xuper-addon.yml` ejecuta el addon + proxy en un runner de GitHub y los publica con un túnel HTTPS: Serveo con cuenta gratuita (`SERVEO_SSH_KEY` + `SERVEO_SUBDOMAIN`, URL fija `https://<alias>.serveousercontent.com` sin dominio ni Cloudflare), Cloudflare Tunnel con token, ngrok con dominio estático o túnel rápido de Cloudflare. GitHub Pages solo publica archivos estáticos, así que no puede reproducir por sí solo. Un job dura ~5 h 33 min; el cron `0 */5 * * *` encola el siguiente y mantiene el servicio. `ADDON_BASE_URL` es opcional: las URLs de stream se construyen con el `Host`/`X-Forwarded-Proto` de la petición.

### Límites honestos

- Tokens y licencias del CDN los emite el portal y pueden caducar o ser rechazados (`401/403`); el proxy los renueva automáticamente en memoria.
- Los tokens están atados a IP: por eso Stremio siempre reproduce por `/xuper/...` del addon y no directo contra el CDN.
- VOD en TS/H.265: hace falta un reproductor con HEVC.
- Al reiniciar el job (cada ~5 h 33 min) las sesiones abiertas caducan; pulsar reproducir de nuevo pide una URL fresca.
- El perfil de Xuper depende de la IP: IPs de Latinoamérica reciben catálogo completo, series y vivo; desde EE. UU. (runners de GitHub) solo «Películas gratuitas», 0 series y 410 en el CDN del vivo. Para reproducción completa usa un backend en Latinoamérica (PC de casa en LAN o VPS LatAm); `GET /debug/xuper` muestra el portal y las filas visibles.
- El proxy y los catálogos de respaldo están versionados en el repo (`xuper-proxy/`, `tools/region-dumped/`); no contienen tokens, licencias ni contraseñas guardadas.

## Versión anterior (solo catálogo)

`backend/server.mjs` y GitHub Pages publican el catálogo estático (sin reproducción) y siguen disponibles para validar la instalación del manifiesto.
