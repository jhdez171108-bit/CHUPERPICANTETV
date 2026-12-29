# CHUPERPICANTETV

Addon Stremio de **TV en vivo, películas y series** con reproducción real a través del proxy Xuper (`xuper-proxy/`).

## Arquitectura

- `backend/xuper-addon.mjs`: servidor del addon (protocolo Stremio) y proxy inverso de `/xuper/*`. Arranca solo el proxy Xuper (`xuper-proxy/server.js`) en `127.0.0.1:8788` y le pide la señal, las licencias y los CDN en memoria.
- `xuper-proxy/` + `tools/region-dumped/`: proxy PortalCore/Portal Xuper (catálogo, licencias live, VOD, firmador HLS, portadas).
- `.github/workflows/xuper-addon.yml`: mantiene el addon público 24/7 desde GitHub Actions (runner + túnel HTTPS), sin PC ni Render.
- `.github/workflows/pages.yml`: publica en GitHub Pages solo un catálogo estático (sin reproducción).

Cadena de reproducción resuelta por el addon:

1. **TV**: `v4/startPlayLive` → señal `{playCode, license}` → `v14/getSlbInfo` → CDN live → `POST /xuper/live/openstream` → URL estable del canal `.../xuper/live/ch/<code>/playlist.m3u8` (el addon la resuelve a la sesión vigente y reabre si el firmador la perdió; los segmentos van por `.../xuper/live/<sid>/s/<url>` firmados por petición).
2. **Películas / series**: `v10/startPlayVOD` → pistas → `v14/getSlbInfo` (CDN VOD) → copias `{base}/vod/{contentId}_media.{ext}` → `POST /xuper/vod/openstream` (copia directa o HLS por rangos).
3. Los tokens del CDN están atados a la IP del proceso, por eso el addon devuelve URLs de su propio `/xuper/...` y retransmite las peticiones al firmador local (misma IP).

## URL fija 24/7 en VPS (actual)

- **URL del addon (dominio):** `https://chuper.dpdns.org/manifest.json` (dominio gratis DigitalPlat + Cloudflare Free, proxy hacia el VPS; respaldo directo: `https://chuper.dpdns.org/manifest.json`).
- El addon corre 24/7 con systemd (`chuper-addon.service`, `ADDON_BASE_URL=https://chuper.dpdns.org`, escucha en `127.0.0.1:8787`). nginx publica el dominio en el puerto 8443 con el certificado de origen de Cloudflare (`/etc/ssl/chuper`) y mantiene el bloque por IP con Let's Encrypt (`shortlived`).
- El portal roto la clave 3DES y la version del cliente (portal200001): el proxy usa la clave nueva, cabeceras `apkVer 49920`/`spkgVer`/`X-Request-Trace`/`X-Client-Meta` y la sesion `v3/snToken` -> `v8/active`; hosts espejo publicados como respaldo.
- **La region importa:** desde EE. UU. (Miami, runners de GitHub) Xuper solo muestra "Peliculas gratuitas", 0 series y el vivo responde 410. Desde Mexico City / Nicaragua / Peru da el catalogo completo (50 peliculas, 50 series) y reproduce.
- En Stremio: **Addons -> Install from URL** -> `https://chuper.dpdns.org/manifest.json`.
- Diagnostico: `GET https://chuper.dpdns.org/debug/xuper` (debe devolver `movies.rows: 27` y `series.rows: 31`).

## Puesta en marcha (alternativa: todo en GitHub)

GitHub Pages **no basta**: solo sirve archivos estáticos y no puede ejecutar Node ni mantener la sesión/CDN de Xuper. La reproducción la da el workflow `Xuper Addon 24/7`, que corre el addon en un runner de GitHub y lo publica con un túnel HTTPS. Tu PC no interviene.

1. Sube este repositorio a `main`. Los workflows se despliegan solos.
2. Elige una URL fija (la opción A es gratis y sin dominio propio):

   **A. Serveo (recomendado si no tienes dominio ni Cloudflare)**
   - Crea una cuenta gratuita en <https://console.serveo.net> y añade tu clave pública SSH en *SSH keys*.
   - Genera la clave en tu PC (solo una vez): `ssh-keygen -t ed25519 -f $env:USERPROFILE\.ssh\serveo_key -C serveo` y pega el contenido de `serveo_key.pub` en la consola de Serveo.
   - En GitHub → *Settings → Secrets and variables → Actions → New repository secret*:
     - `SERVEO_SSH_KEY` = la clave privada `serveo_key` en base64, en una sola línea: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\.ssh\serveo_key"))`
     - `SERVEO_SUBDOMAIN` = el nombre que quieras, p. ej. `chuperpicantetv` (tu URL fija será `https://chuperpicantetv.serveousercontent.com/manifest.json`; el dominio actual es `https://chuper.dpdns.org/manifest.json`).
   - El túnel de cuenta gratuita de Serveo no caduca mientras el SSH siga conectado; el aviso anti-phishing de Serveo solo afecta a navegadores (Stremio recibe el JSON y los streams sin problema).

   **B. Cloudflare Tunnel con nombre (URL fija si ya tienes un dominio en Cloudflare)**
   - Panel de Cloudflare → **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**.
   - Copia el **token** y guárdalo como secreto `CLOUDFLARE_TUNNEL_TOKEN`.
   - En el túnel: **Public hostname** → `xuper.tudominio.com` → servicio **HTTP** → `localhost:8787`.

   **C. ngrok** (cuenta gratuita: `NGROK_AUTHTOKEN` y opcional `NGROK_DOMAIN` = dominio estático asignado, p. ej. `mi-addon.ngrok-free.app`). Mide 1 GB de tráfico y 20 000 peticiones al mes (≈ 1,5 h de vídeo): solo para probar o uso muy ligero.

   Opcional en cualquier caso: secreto `ADDON_PUBLIC_URL` = tu URL pública (`https://tu-host`). Si no lo defines, el workflow usa la URL del túnel que detecte y comprueba el manifiesto igualmente.
3. En GitHub → **Actions → Xuper Addon 24/7 → Run workflow** (o espera al cron). El job queda activo ~5 h 33 min; el cron (`0 */5 * * *`) encola el siguiente job y toma el relevo sin cortes. La URL fija aparece en el resumen del job (*Summary*). Si acabas de añadir los secretos con un job ya en marcha, abre ese run y pulsa **Cancel workflow**: el run en cola arranca en segundos y ya sale con la URL fija.
4. En Stremio: **Addons → Install from URL →** `https://<tu-host>/manifest.json`.

Sin ningún secreto de túnel el workflow usa un túnel rápido de Cloudflare (`trycloudflare.com`): funciona, pero la URL cambia en cada relevo. La URL pública del túnel en uso se publica sola en `addon-url.txt` y en la portada de GitHub Pages: <https://jhdez171108-bit.github.io/CHUPERPICANTETV/>.

### Créditos de GitHub Actions

Repositorio público = minutos gratuitos y sin límite en runners estándar. Un job 24/7 consume ~288 min/día de cuota gratuita.

## Uso local

```bash
node backend/xuper-addon.mjs
# addon en http://127.0.0.1:8787/manifest.json  (proxy Xuper interno en 127.0.0.1:8788)
```

Variables: `PORT` (8787), `HOST` (0.0.0.0), `XUPER_PROXY_PORT` (8788, puerto interno del proxy), `ADDON_BASE_URL` (opcional; si falta se deduce del `Host` de la petición), `XUPER_UPSTREAM_URL` (opcional; proxy ya arrancado aparte), `XUPER_ADDON_NO_PROXY=1` (no lanzar el proxy hijo). `XUPER_HIDE_CHANNELS` (códigos de canal separados por coma que no deben aparecer en el catálogo, p. ej. `cyx_93531158996778016` para ocultar ECDF).

`backend/server.mjs` sigue siendo el addon mínimo (solo TV, streams estáticos autorizados) que usan los tests anteriores.

### En la TV de casa (red local, IP de Latinoamérica)

Xuper decide el perfil según la IP que lo consulta: desde Latinoamérica (Perú, Nicaragua…) da catálogo completo, series y señal de vivo; desde EE. UU. solo deja «Películas gratuitas», 0 series y el CDN del vivo responde 410. Los runners de GitHub están en EE. UU., así que el addon de Actions publica catálogo pero no reproduce bien. Para ver todo en la TV, ejecuta el addon en un equipo de casa (IP de Latinoamérica) y publícalo en la red local:

- `scripts/iniciar-addon-tv.bat` (doble clic) o `set HOST=0.0.0.0` + `node backend/xuper-addon.mjs`; el `.bat` muestra la URL de la LAN.
- En Stremio de la TV: **Addons → Install from URL** → `http://<ip-del-PC>:8787/manifest.json` (TV y PC en la misma red).
- Las URLs de stream salen con `http://` para IPs de red local (10.x, 172.16-31.x, 192.168.x) y con `https://` para túneles; `ADDON_BASE_URL` manda si está definida.
- `GET /debug/xuper` resume el portal asignado a tu IP y las filas VOD visibles (perfil gratis o completo).

## Endpoints del addon

- `GET /manifest.json`
- `GET /catalog/tv/chuperpicantetv_live.json` (+ `genre=`, `search=`, `skip=`)
- `GET /catalog/tv/chuperpicantetv_live_<categoria>.json` (+ `search=`, `skip=`) — un catálogo por categoría: `deportes`, `noticias`, `peliculas`, `series`, `infantil`, `documentales`, `musica`, `24_7`, `religion`, `abiertos`, `otros`
- `GET /catalog/movie/chuperpicantetv_peliculas.json` (+ `genre=`, `search=`, `skip=`)
- `GET /catalog/series/chuperpicantetv_series.json` (+ `genre=`, `search=`, `skip=`)
- `GET /meta/{tv|movie|series}/<id>.json`
- `GET /stream/{tv|movie|series}/<id>.json`
- `GET /xuper/image?url=<póster>&w=&h=` (portadas), `GET /xuper/live/ch/<code>/playlist.m3u8` (URL estable del canal en vivo), `GET /xuper/live/<sid>/playlist.m3u8`, `GET /xuper/vod/<sid>/index.m3u8` (HLS clásico: segmentos `seg/<n>.ts`), `GET /xuper/vod/<sid>/range.m3u8` (HLS por rangos, `#EXT-X-BYTERANGE`), `GET /xuper/vod/<sid>/seg/<n>.ts`, `GET /xuper/vod/<sid>/s/<copia>`
- `GET /health`

Identificadores: `chuperpicante_<code>` (canales), `chupervod_m_<contentId>` (películas), `chupervod_s_<contentId>` y `chupervod_s_<contentId>:<temporada>:<episodio>` (series).

## Estado funcional

- Requiere el proxy Xuper vivo (licencias, sesión y CDN en memoria). El job de Actions lo mantiene y se reinicia cada ~5 h 33 min; las URLs de stream abiertas antes del reinicio dejan de servir y Stremio pide una nueva al pulsar reproducir.
- El VOD del portal es TS/H.265: el addon lo sirve como HLS (`index.m3u8` por rangos). El reproductor debe soportar HEVC (Stremio de escritorio/móvil/TV; el navegador web depende del códec del sistema).
- El catálogo de TV sale de `data/channels.json` (1034 canales públicos, orden del portal) y se refresca solo cada 6 h con `v6/getLiveData` del portal (a través del proxy): entran los canales nuevos y salen los que Xuper retira (p. ej. La Granja VIP 2 HD, que ya no existe en el catálogo y daba 404).
- Los canales se agrupan por categoría con reglas de nombre (`backend/channel-categories.mjs`, el portal no trae géneros de TV en vivo): además del catálogo «TV en vivo» completo (con filtro `genre=`), cada categoría tiene su propio catálogo para explorar sin recorrer los 1034 canales. Dentro de cada categoría se ordenan por nombre.
- El firmador de vivo (`xuper-proxy/live-stream.js`) arma su propia ventana deslizante de 12 segmentos (~60 s) con `MEDIA-SEQUENCE` correlativo (+1 por segmento). El CDN del portal solo publica 6 segmentos (~30 s, igual que el buffer de Roku) y en ECDF el portal salta la secuencia (+2140), lo que hacía que el reproductor vaciara el buffer y quedara 20–30 s en negro; el CDN conserva los segmentos varios minutos, así que el proxy los sigue sirviendo aunque ya salgan del manifiesto del portal. Los catálogos VOD salen de la pestaña Películas/Series del portal (listado «All» y filas por género/búsqueda).
- El agente de portal (`xuper-proxy/portal-agent.js`) mantiene al día los servidores de Xuper sin reiniciar: revalida el DCS cada 3 min, sondea el host publicado por TCP cada 30 s y le pide una sesión anónima (`v8/active`) cada 60 s. Dos fallos seguidos (o dos avisos de peticiones sin respuesta que llegan del proxy) fuerzan un handshake DCS inmediato, y los cinco módulos leen el par de hosts de un snapshot compartido que se actualiza en caliente. Cuando Xuper muda de servidor, el proxy engancha el nuevo solo; los jugadores conservan la misma URL estable.
- Los segmentos del vivo se bajan una sola vez por URL: el adelanto (últimos 5 segmentos de la ventana) y todos los reproductores que pidan ese segmento comparten la misma descarga (`segmentJobs`), que se sirve desde caché (60 s, 8 segmentos) si ya terminó. Si el CDN contesta `206` a un `Range`, el resto del segmento se pide en hasta 3 conexiones en paralelo (`RANGE_MAX_PARTS`) y se emite en orden: es lo que absorbe los segmentos lentos (de 8–36 s a 1–2 s). Si todos los CDN fallan un momento, se sirve el último playlist bueno durante 25 s (`PLAYLIST_STALE_MS`) en vez de un 502.
- Los trozos del VOD (4 MiB, alineados a paquetes TS de 188 bytes) se adelantan 2 por delante (`VOD_PREFETCH_AHEAD`), se bajan por rangos paralelos de 1 MiB (hasta 4 conexiones) y se reparten entre quienes pidan el mismo trozo. Además cada trozo terminado se guarda en disco por contentId (`xuper-proxy/vod-disk-cache.js`, `/var/cache/chuper-vod` en Linux, tope 8 GiB con expulsión LRU): el segundo cliente que ve la misma película o episodio recibe los trozos en ~0,1 s sin volver a tocar el CDN de Xuper, y el plan y los primeros trozos se empiezan a preparar al abrir el stream, antes de que el reproductor pida la playlist.
- El SLB de Xuper trae varios CDN espejo para el mismo título (cfl, goog, cs): `vodCdnsFromSlb` ya no descarta los que no son cfl y el firmador VOD sondea todas las copias a la vez con `Range: bytes=0-1`; la primera que declara tamaño queda como primaria y las demás de respaldo. Si el tramo no recibe cabeceras en 1,2 s (`VOD_HEDGE_MS`), el mismo tramo se pide también a otro espejo y gana el que termine primero; si una copia falla, el tramo pasa a la siguiente.
- El ZIP original de Xuper pedía permanecer privado; ahora el proxy y los catálogos de respaldo viven en el repo (`xuper-proxy/`, `tools/region-dumped/`), sin tokens ni licencias guardadas.

## Desarrollo

Requisitos: Node.js 20 o superior.

```bash
node --test backend/*.test.mjs
node scripts/build-pages.mjs
```

Documentación técnica: `docs/XUPER_STREMIO_INTEGRATION.md`, `xuper-proxy/README.md`.
