# Base de trabajo: CHUPERPICANTETV + Xuper (verificado 2026-12-29)

> Esta es la fuente de verdad. Antes de investigar otro proyecto o tocar el protocolo,
> retesta lo de aqui. Solo si algo de aqui falla en vivo se busca mas alla.
> Ultimo estado: **todo funciona** por https://chuper.dpdns.org (TV en vivo, peliculas y series).

## 1. Que hay montado (produccion)

| Pieza | Valor |
|---|---|
| URL del addon | https://chuper.dpdns.org/manifest.json (respaldo directo: https://64.177.88.233:8443/manifest.json) |
| VPS | Vultr 64.177.88.233 (Mexico City, Ubuntu 22.04). NO tocar la instancia de Miami (149.28.105.67). NO reiniciar el VPS. |
| SSH | `ssh.exe -i "C:\Users\Cyber Tarea\.ssh\vultr_chuper" -o BatchMode=yes -o StrictHostKeyChecking=no root@64.177.88.233 "<cmd>"` (imprime un banner HTML: ignorarlo) |
| SSH (archivos) | `scp.exe -i <misma llave> ... root@64.177.88.233:/ruta` |
| Dominio | chuper.dpdns.org (DigitalPlat FreeDomain, gratis; NS aiden/nicole.ns.cloudflare.com). Vence 2027-12-29. |
| Cloudflare | Zona chuper.dpdns.org id `e20a28e1abcb1b69650b5e1367ad8564` (cuenta `92e459cccfe98dcd54234ada4dcbc859`), plan Free, activa. A `@` y `addon` -> 64.177.88.233, proxied. ssl=strict, always_use_https=on, cache_level=aggressive. |
| Origin Rule (Cloudflare) | `http_request_origin` id 8d6abff267004bd0b10b12e8b576a9a7: puerto de origen 8443 para chuper.dpdns.org y addon.chuper.dpdns.org (el 443 del VPS lo usa hcr-server). |
| Cache Rules (Cloudflare) | ruleset `http_request_cache_settings` id f7be78ea846043deb962198bfc6ac69f: (1) bypass para /manifest.json, /health, /catalog/*, /meta/*, /stream/*, /xuper/live/*, /debug/*; (2) logo; (3) /xuper/vod/* cache 30 dias borde / 1 dia navegador. |
| Certificado de origen | /etc/ssl/chuper/origin.key y origin.crt (Cloudflare Origin CA, SAN chuper.dpdns.org + *.chuper.dpdns.org). |
| nginx | `sites-enabled/chuper-domain`: listen 8443 ssl, server_name chuper.dpdns.org addon.chuper.dpdns.org, proxy 127.0.0.1:8787 (proxy_buffering off, timeouts 120 s). `chuper-https` (8443 default_server, cert Let's Encrypt /etc/letsencrypt/live/chuper-ip/) sirve la IP. Tras tocar nginx: `nginx -t && systemctl reload nginx`. |
| Servicio | `/etc/systemd/system/chuper-addon.service` -> node /opt/chuperpicantetv/backend/xuper-addon.mjs, PORT=8787, HOST=127.0.0.1, XUPER_PROXY_PORT=8788, ADDON_BASE_URL=https://chuper.dpdns.org, Restart=always. El addon lanza como hijo `xuper-proxy/server.js` en 127.0.0.1:8788. Reiniciar: `systemctl restart chuper-addon`. |
| Codigo en VPS | /opt/chuperpicantetv (backend/, xuper-proxy/, data/, tools/). |
| Respaldos | /opt/chuperpicantetv/xuper-proxy.bak-20261229-p200001, /opt/chuperpicantetv.bak-20261229-2..5, chuper-addon.service.bak-20261229. |
| Repo | https://github.com/jhdez171108-bit/CHUPERPICANTETV, clon local `C:\Users\Cyber Tarea\OpenUncensored\CHUPERPICANTETV`. Push: `powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\Cyber Tarea\OpenUncensored\.ghpush-chuper.ps1"`. |
| Zona vieja | jinchonichaserver.shop (Nominalia, vence 21-ene-2027, no se renueva; zona CF en pending). Ya no importa. |
| Borradores locales | `C:\Users\Cyber Tarea\OpenUncensored\.work-xuper` (archivos parcheados + .orig). El repo es la fuente de verdad. |

## 2. Lo que funcionaba y lo que cambio (29-dic-2026)

- **Sintoma:** el catalogo principal salia vacio (`{"metas":[]}`) aunque la busqueda si listaba y reproducia. En logs: `portal_rc_portal200001`, `active_rc_portal200001_版本已停止使用` ("version detenida").
- **Causa real:** Xuper retiro/roto el protocolo viejo (clave 3DES `e7af1ed7...`, cabecera `apkVer 43404`, activacion directa con `v8/active`). Respondia `portal200001` de forma intermitente (9 de 12 llamadas a `v8/active`; `getShelveData` 10 de 10). No era Cloudflare ni el dominio.
- **Solucion aplicada (la que funciona):** la misma que usa el port comunitario XuperTV/Kino (repo cristianco7/XUPER-HYDRA-PORT-WEBOS, `magis.js`, actualizado 28-dic-2026). Aplicada en `cdn-refresh.js`, `vod-catalog.js`, `vod-play.js`, `live-license.js` del proxy. Commit `1e181df`.
- **Si el portal vuelve a cambiar:** comparar primero `magis.js` de ese repo (constantes al inicio del archivo) y portar los valores; no inventar.

### 2.1 Protocolo PortalCore que funciona (verificado)

- **Sobre:** 3DES-EDE/ECB/PKCS5, clave hex `db5ddfdb869cff5e1beffe1cd37fdadb4f7fdfcdde69dd5b` (rotada; la vieja era e7af1ed7de1ffddd7bd3fe37ebdffde9ef3fe1ae39edfeb8, que sigue en local-portal.js solo para decodificar entradas). Cuerpo = hex(base64(cifrado)). Si la respuesta trae `data` como texto, se descifra con la misma clave y se parsea.
- **Cabeceras POST:** `apk: com.android.msandroid`, `apkVer: 49920`, `spkgVer: 2024-12-06 10:43:45_33_13_`, `X-Request-Trace: <uuid v4>`, `X-Client-Meta: md5(trace + "213f24ac-14b7-4c03-a209-383ead1b014f")`, `User-Agent: okhttp/3.12.12`, `Content-Type: application/json;charset=utf-8`.
- **Hosts del portal (10):** edastu.udigkkrc.com, brkhzs.udigkkrc.com, mptec.dhkrxuzcy.com, ftmrmy.jdfey0cd.com, fuxok.nguvmqhpk.com, eajmnp.hcgv1dt8.com, hinumz.a878kkoyc.com, krdwvd.swcaw7qx.com, osuhk.m3x8o50te.com, oogoy.f30c96w8.com. El DCS devuelve eajmnp/krdwvd; edastu responde rapido. Estan en `DEFAULT_HOSTS` de cdn-refresh.js y los modulos lo usan.
- **Identidad de dispositivo (deviceDict):** loginType `2`, appLanguage `en`, hardwareInfo `ranchu`, model y product `sdk_gphone64_arm64`, cpu `arm64-v8a`, B29 ``, reserve1 `583442714b345572434a4d5769637461545a735936413d3d`, deviceToken ``, drmId `0iSGEyv2EqiS/nqI/I3hqdu12irw5Q3/uqrWvRFx9bM=`, sdkVer `33`, apkVersion `49920`, sysVersion `2024-12-06 10:43:45_33_13_`, appId `com.android.msandroid`, sn.
- **Sesion (2 pasos obligatorios):**
  1. `POST /api/portalCore/v3/snToken` con deviceDict + huella (board goldfish_arm64, brand google, cpuAbi arm64-v8a, device emu64a, diskInfo 8GB, display sdk_gphone64_arm64, fingerprint google/sdk_gphone64_arm64/emu64a:14/UE1A.230829.036/11228894:user/release-keys, hardware ranchu, host abfarm, manufacturer Google, ramSize 4GB, romSize 8GB, tags release-keys, verId "", androidId/cpuId/serialNumber hex aleatorio, etheMac/gatewayMac/wifiMac MAC aleatorias) -> `{snToken, isNew}`.
  2. `sn` = el de la respuesta; si falta, `md5(snToken + "ntFT65w6itH!lHCPw7D=@qnsFC5adD28")`.
  3. `POST /api/portalCore/v8/active` con deviceDict(sn) + `snToken`, authVersion "", authCode "", preCode "", macAddr `02:00:00:00:00:00`, reserve1 "", openNum 4, channel "default", matadata "", signdata "" -> `{userId, userToken, ...}`.
- **Bean base de cada llamada:** portalCode `masnew`, userId, userToken, hasPay, userIdentity, appVer `49920`, lang `es` + deviceDict(sn).
- **Rutas y parametros verificados:**
  - `getNextColumns` `{columnCode: "masnew_movies" | "masnew_series" | ..., pageNum, pageSize, version: ""}` -> `recommendList` (27 filas en movies, 31 en series; cada fila trae hasta 10 fichas de muestra en `assetList`).
  - `v3/getShelveData` `{columnId, columnType: "2", pageNum, pageSize, numDisplay: null, encryptVersion: 0}` -> `assetList`, `assetListTotalSize` (columna All de movies 76263: 32108 fichas; All de series 76235: 21947).
  - `v3/searchByName` `{value, type: "1", columnId: "", filter: "", pageNum, pageSize}` -> `totalSize`, `searchItemList`.
  - `v4/getItemData` `{contentId, type: "1" (o "0" para series), sortType, language, macAddr}`.
  - `v10/startPlayVOD` `{columnId: 0, contentId, seriesContentId, type: "1", startTime: 0, authType: ""}` -> pistas; `v14/getSlbInfo` `{type: "merge", encMediaSupported: 1, liveCodeList: ["masnew_live"], appParams: "", pipFlag: "0"}` -> CDN vod.
  - Vivo: `v6/getLiveData` / `v4/startPlayLive` (1034 canales, 2142 direcciones; licencia ~7 dias). `v15/getSlbInfo` -> CDN live.
- **portal200001** = "版本已停止使用". Con el protocolo nuevo todas las llamadas dan `returnCode "0"`. En los modulos, `portal200001` se trata como fallo de sesion (renueva) y demas `portalNNNNNN` son errores de negocio.

## 3. Addon (rutas propias, base https://chuper.dpdns.org)

- `GET /manifest.json` (logo en https://chuper.dpdns.org/logo.svg), `GET /health`, `GET /debug/xuper` (debe dar `movies.rows: 27` y `series.rows: 31`).
- Catalogos: `/catalog/movie/chuperpicantetv_peliculas.json`, `/catalog/series/chuperpicantetv_series.json`, `/catalog/tv/chuperpicantetv_live.json` (50 metas por pagina, 100 canales por pagina). Genero/busqueda: `/catalog/movie/chuperpicantetv_peliculas/search=<texto>.json`, `/catalog/movie/chuperpicantetv_peliculas/genre=<genero>.json`.
- `/meta/movie/<id>.json`, `/meta/series/<id>.json`, `/stream/movie/<id>.json`, `/stream/series/<id>.json`, `/stream/tv/<id>.json`.
- IDs: pelicula `chupervod_m_<contentId>`, serie `chupervod_s_<contentId>`, episodio `chupervod_s_<contentId>:<temporada>:<episodio>`.
- URLs que devuelve el stream: `https://chuper.dpdns.org/xuper/vod/<sid>/index.m3u8` (HLS VOD, segmentos `seg/<n>.ts`) o `https://chuper.dpdns.org/xuper/live/ch/<code>/playlist.m3u8` (HLS vivo). Imagenes: `/xuper/image?url=...&w=&h=`.

## 3.1 Vivo (TV): como funciona y que se cambio (29-dic-2026, addon 2.0.12)

**Sintoma:** cortes y pantallas negras de hasta ~30 s en Tavo TV (los canales se caen al rato; el VOD no).
**Causa (medida, no supuesta):** no era Cloudflare ni el dominio; es el CDN de Xuper + fallos propios del proxy.

Lo medido el 29-dic desde el VPS contra el CDN de Xuper:
- GET completo de un segmento de 2.28 MB: **51.9 s** (44 KB/s). El mismo segmento por rangos: sonda de 256 KiB en 0.94 s y el resto (2.02 MB) en 3 rangos en paralelo en **1.4 s**. El CDN va rapido por rangos y a trompicones si se pide entero.
- Playlist del CDN: el CDN #1 contesta en 60-500 ms pero a rachas da **409/404** o no contesta (logs `playlist CDN #n respondio 409/404`); los CDN #2/#3 suelen ser 404 para ese canal.
- El CDN **re-firma cada segmento en cada refresco**: mismos nombres (`..._<canal>_shisui_<id>.ts`) con `Expires=` y `Signature=` nuevos.

Fallos que habia en `xuper-proxy/live-stream.js`:
1. Identidad del segmento = nombre + query. Como la firma cambia en cada refresco, los mismos 6 segmentos contaban como nuevos: la ventana de 12 quedaba con 6 segmentos duplicados dos veces, `MEDIA-SEQUENCE` saltaba de 6 en 6 y la cache no servia (se re-descargaba todo cada refresco).
2. Si un trozo por rangos fallaba o el CDN cortaba a mitad, `finishJob` cerraba el segmento con `Content-Length` del total y los bytes que hubiera, y ademas lo cacheaba 60 s: el reproductor recibia un TS cortado (corte / pantalla negra).
3. Sin reintentos de la sonda; timeout de 12 s; el GET completo (cuando el CDN ignora rangos) podia tardar 50 s.
4. La playlist se pedia CDN por CDN en fila (hasta 9 s); con rachas de 409/404 solo se servia el respaldo 25 s y al vencer el addon reabria sesion (nuevo `sid` = cache y adelanto perdidos, y otro `playCode` al portal -> mas 409).

Cambios (addon 2.0.12):
- `segmentKey(url)` = solo el nombre del archivo. Ventana sin duplicados, secuencia +1 por segmento nuevo; cache y descargas en curso por nombre; la ventana actualiza la URL firmada mas reciente de cada segmento.
- Segmento: sonda de 256 KiB -> resto en trozos de ~384 KiB con hasta 6 conexiones a la vez; cada trozo con 4 s sin datos / 7 s de tope, hasta 4 intentos; un trozo >256 KiB que falla dos veces se parte en dos mitades; si un trozo se rinde, `job.incomplete` y **no se cachea**; `finishJob` solo cachea cuando `total >= esperado`.
- Ventana y cache: `LIVE_WINDOW_SEGMENTS=12`, `PREFETCH_AHEAD=4`, `MAX_SEGMENT_JOBS=4`, 10 segmentos / 18 MB por sesion (el VPS tiene 1 GB), TTL 60 s, cache ociosa se suelta a los 90 s.
- Playlist (`refreshPlaylist`): se pregunta primero al CDN preferido; si falla, los demas a la vez y gana el primero que devuelva HLS; una ronda de reintento a los ~180 ms; 3 s por CDN y 7 s de presupuesto; si no hay senal se sirve el ultimo playlist bueno hasta **60 s** (`PLAYLIST_STALE_MS`).
- Sondeo de fondo (`ensurePoller`): mientras el reproductor pide el playlist (ultimos 60 s) se refresca la ventana cada ~2.5 s y se adelantan segmentos aunque el reproductor no pida en ese instante; si el playlist tiene <= 6 s se entrega al instante; el sondeo se apaga solo cuando nadie mira.
- `serveStableLivePlaylist` (`backend/xuper-addon.mjs`): 3 intentos; solo un 404 del proxy reabre sesion (sesion perdida); un 502 o corte de tiempo reintenta la MISMA sesion; pausa de 120 ms.

Verificado despues (por https://chuper.dpdns.org, GH VIP S9 HD, 80 s simulando Tavo TV): 50 segmentos bajados, 0 malos (TS con sync cada 188 bytes y `Content-Length` exacto), 0 lentos (>3 s), max 2.2 s, playlist max 242 ms, 0 fallos, 0 duplicados, secuencia +1. Tambien OK: NBA Eventos, BALLY SPORTS MIDWEST HD, ANTENA LATINA HD y la pelicula Audrey (playlist 200 y segmentos 200 integros).

Como reprobar:
- `node "$env:TEMP\tavo-sim.cjs" <indice> <segundos>` en el PC: simula Tavo TV por el dominio y valida el TS (sync 0x47) y el Content-Length.
- `node "$env:TEMP\smoke.cjs"`: 3 canales al azar + pelicula.
- En el VPS: `/tmp/livediag.mjs <code> 50` (playlist directa a cada CDN) y `/tmp/segdiag.mjs <code>` (GET completo vs rangos). Codigos de canal en `/catalog/tv/chuperpicantetv_live.json` (el id quita `chuperpicante_`).
- Respaldos: `/opt/chuperpicantetv/xuper-proxy.bak-20261229-livefix` y `/opt/chuperpicantetv/backend/xuper-addon.mjs.bak-20261229-livefix`.

### 3.3 Categorias de peliculas y series (31-dic-2026, addon 2.0.14)

- Cada categoria es un catalogo propio en el manifest (igual que las categorias de canales), alimentado por una fila del portal (`getNextColumns`) que ya viene ordenada por lo mas nuevo. Definicion en `VOD_CATEGORIES` de `backend/xuper-addon.mjs`: `row` = nombre de la fila del portal, `columnId` = su numero (respaldo si el portal la renombra). Si la fila no existe se usa `columnId`.
- El catalogo principal (`chuperpicantetv_peliculas`, `chuperpicantetv_series`) conserva el selector `genre` con todas las filas; las categorias no llevan selector (solo búsqueda/skip).
- **Peliculas (19 catalogos):** principal, Estrenos (fila 2026, 76264), Estrenos de cine (2026 Peliculas teatrales, 79105), Accion (76275), Comedia (76274), Terror (Horror, 76273), Suspenso (76283), Crimen (76272), Ciencia ficcion (76286), Aventuras (76288), Romantico (76282), Familia (76277), Fantasia (Fantastico, 76278), Documental (88832), HBO (76266), Prime Video (76267), Apple TV+ (76268), Paramount+ (83893), Hulu (76270).
- **Series (21 catalogos):** principal, Estrenos (2026, 76237), Drama (76245), Comedia (76262), Terror (Horror, 76260), Suspenso (76252), Crimen (76259), Misterio (76248), Ciencia ficcion (76258), Romantico (76251), Familia (76254), Telenovelas (76236), Drama Coreano (79106), Serie Turquia (84219), Documental (88831), Reality (Reality-TV, 76239), HBO (76243), Prime Video (76238), Apple TV+ (83897), Paramount+ (83899), Hulu (83898).
- IDs: `chuperpicantetv_peliculas_<cat>` y `chuperpicantetv_series_<cat>` (p. ej. `chuperpicantetv_peliculas_terror`, `chuperpicantetv_series_comedia`).
- Verificado 31-dic por https://chuper.dpdns.org: manifest 2.0.14 con 52 catalogos (12 TV + 19 peliculas + 21 series), 13 categorias probadas dan 200 con 50 fichas y posters en 350-500 ms, `skip=50` pagina bien. Pruebas `node --test backend/xuper-addon.test.mjs`: 22/22.
- Si el portal agrega o renombra filas: mirar la lista con `resolver.getTab('movies'|'series')` (ver /tmp/rows.mjs) y ajustar `VOD_CATEGORIES`.
- Respaldo: `/opt/chuperpicantetv/backend/xuper-addon.mjs.bak-20261231-cats`.

### 3.2 Watchdog y manifest (30-dic-2026, addon 2.0.13)

- **El "bot" que vigila** es `/usr/local/bin/chuper-addon-watchdog.sh` (cron de root cada minuto; copia en `scripts/chuper-addon-watchdog.sh`). Log: `/var/log/chuper-watchdog.log` (linea `ok pid=... rss=...` cada 10 min, y `addon sin respuesta; reiniciando` cuando reinicia).
- **Sintoma:** "no anda Xuper" a ratos. No era el portal caido: el watchdog revisaba `/manifest.json`, que depende del portal de Xuper; con el portal tardando 30-45 s (visto `manifest.json rt=44.78` en `/var/log/nginx/chuper-timing.log` a las 01:46 UTC del 30-dic) el watchdog reiniciaba el addon sin necesidad (00:48:39 y 01:46:37 UTC) y durante el reinicio Tavo TV no recibe nada. En esa misma racha (00:22-00:48 y 01:40-01:46 UTC) hubo 133 `segmento incompleto` (solo la sonda de 262144 B) y `/v3/searchByName` tardo 32 s: el portal y el CDN de Xuper iban lentos a la vez. Tras el reinicio de las 01:46:39, cero incompletos.
- **Arreglo:**
  - Watchdog revisa `/health` (instantaneo, no depende del portal), 3 intentos con 4 s entre ellos; solo reinicia si el proceso de verdad no contesta.
  - `/manifest.json` (`buildManifest`/`composeManifest`) sirve al instante el ultimo manifest guardado aunque haya vencido y lo renueva por detras (no espera al portal).
  - `live-stream.js`: cuando un trozo se rinde, el log dice el estado del CDN (`trozo de N B sin completar tras X intentos (CDN 403 / sin respuesta / CDN 206 con M de N bytes); segmento incompleto`).
- Respaldos: `/usr/local/bin/chuper-addon-watchdog.sh.bak-20261230`, `/opt/chuperpicantetv/backend/xuper-addon.mjs.bak-20261230`.

### 3.4 VPS que "no responde" y hay que reiniciar a mano (31-dic-2026): era memoria del VPS, no Cloudflare

- **Sintoma:** Tavo TV deja de cargar y hay que reiniciar la VPS a mano. Reinicios manuales vistos en `last -x reboot`: 30-dic 19:50 y 22:10 UTC, 31-dic 01:48, 15:18 y 16:41 UTC.
- **Causa:** la VPS tenia **1 GB de RAM** (951 MB usables). El kernel registro **1138** veces `TCP: out of memory -- consider tuning tcp_mem` (desde el 29-dic 16h). En Ubuntu `tcp_rmem/tcp_wmem` podian crecer hasta 64 MB por socket y `tcp_mem` topaba en 170 MB (21297/28396/42594 paginas): con las conexiones del proxy (trozos en paralelo de cada canal + VOD + imagenes) la memoria TCP se agotaba, las conexiones nuevas se colgaban y Cloudflare no llegaba al origen. Ademas el 30-dic 12:00:35 el OOM-killer mato el node del addon (`Out of memory: Killed process ... node`, 447 MB RSS, chuper-addon.service).
- **Cloudflare no era:** cuando la VPS esta sana, el dominio y la IP directa responden 200 en 0.3-0.6 s.
- **Arreglo:** la VPS ya tiene **2 GB** (1957 MB, ~1360 MB disponibles, swap 0) y se aplico `/etc/sysctl.d/99-chuper-tcp.conf` (copia en `scripts/sysctl-99-chuper-tcp.conf`): `tcp_rmem/tcp_wmem` max 8 MB por socket y `tcp_mem` 49152/98304/196608 (192/384/768 MB).
- **Verificado 31-dic 16:50 UTC:** 60 s de canal en vivo por el dominio -> 63/63 segmentos integros, max 689 ms, 0 fallos de playlist; RAM 640 MB usada de 1957, proxy 355 MB RSS, addon 109 MB; 0 `TCP: out of memory` tras el reinicio y el ajuste.
- **Si vuelve a colgarse:** `last -x reboot`; `grep -c "TCP: out of memory" /var/log/kern.log`; `free -m`; `cat /proc/net/sockstat` (campo mem en paginas de 4 KB); `tail /var/log/chuper-watchdog.log`. Si `curl -k https://64.177.88.233:8443/health` tampoco responde desde fuera, no es Cloudflare: es la VPS.

### 3.5 Memoria del VPS: swap en SSD, zram y liberacion (31-dic-2026)

- **Swap (archivo en SSD):** `/swapfile` paso de 2.4 GB a **4 GB** (ext4, `/etc/fstab` ya lo montaba; 43 GB libres en disco). Es el area de paginacion: si la RAM se llena, el kernel mueve paginas frias al SSD en vez de colgarse o matar procesos.
- **zram (swap comprimido en RAM):** `zram-swap.service` (`scripts/zram-swap.service`) crea `/dev/zram0` de 1 GB con lz4 y prioridad 100 (se usa antes que el SSD; comprime ~2-3x). Total de swap visto por el sistema: **5 GB** (1 GB zram + 4 GB SSD).
- **swappiness = 20** (`/etc/sysctl.d/99-chuper-mem.conf`, copia en `scripts/sysctl-99-chuper-mem.conf`): el swap se usa antes de llegar al limite, sin tirar de el de mas (los buffers del vivo deben vivir en RAM).
- **Tope de memoria de Node:** `Environment=NODE_OPTIONS=--max-old-space-size=512` en `chuper-addon.service` (lo hereda el proxy hijo): V8 recolecta antes de que el proceso crezca sin control (addon ~100-130 MB, proxy ~250-350 MB RSS).
- **Liberar memoria cada cierto tiempo:** si, pero solo cuando hace falta. El watchdog (cron cada minuto) ahora registra `mem=<MB disponibles>` cada 10 min y, si `MemAvailable` baja de **300 MB**, hace `sync; echo 1 > /proc/sys/vm/drop_caches` (suelta la cache de paginas; no toca la memoria de las apps) y lo anota en `/var/log/chuper-watchdog.log`. Soltar cache con memoria de sobra no ayuda: se vuelve a llenar sola.
- Verificado 31-dic 16:59 UTC: `free -m` 1957 MB RAM (1218 disponibles), swap 5119 MB (0 en uso), zram lz4 activo, swappiness 20, addon 100 MB y proxy 290 MB RSS, /health 200 en 0.8 ms. Respaldo de la unidad: `chuper-addon.service.bak-20261231-mem`.

### 3.6 Cloudflare bloqueo la zona chuper.dpdns.org (2-ene-2027): usar la IP directa

- **Sintoma:** Tavo TV/Stremio dejan de cargar; `https://chuper.dpdns.org/manifest.json` devuelve **HTTP 403 "Website Access Blocked - Cloudflare has restricted access to this website due to Terms of Service violations. The affected zone is chuper.dpdns.org"` (pagina de Cloudflare). El VPS esta sano: por la IP directa `https://64.177.88.233:8443/health` da 200 en 0.3-0.4 s.
- **Arreglo inmediato:** URL del addon en Tavo TV/Stremio -> **https://64.177.88.233:8443/manifest.json**. El certificado de la IP (`/etc/letsencrypt/live/chuper-ip`, perfil shortlived, SAN IP 64.177.88.233, renovacion webroot por ARI) es valido y no hace falta `-k`.
- **Cambio en el addon:** `Environment=ADDON_BASE_URL=https://64.177.88.233:8443` en `chuper-addon.service` (respaldo `chuper-addon.service.bak-20270102-cf`). `baseFromRequest` usa ese override, asi que manifest, imagenes y URLs de stream/playlist salen ya con la IP; antes de este cambio el manifest por IP devolvia stream URLs con el dominio bloqueado.
- **Verificado 2-ene 06:15 UTC por la IP:** catalogo TV 100 canales, GH VIP playlist 200 y segmento 200 (2.12 MB, TS OK, 177/773 ms), pelicula Audrey playlist 200 y seg/0 200 (4.00 MB).
- **Certificado IP:** vence 6-ene-2027 10:06 UTC; `certbot` lo renueva solo (snap.certbot.renew.timer dos veces al dia; `ari_retry_after = 2027-01-02T04:14:59`). Si hiciera falta: `certbot renew --cert-name chuper-ip` y `systemctl reload nginx`.
- Si Cloudflare levanta el bloqueo, `https://chuper.dpdns.org/manifest.json` volvera a funcionar; mientras tanto la IP es la via. Para reclamar: soporte de Cloudflare (el 403 es de la zona, no del VPS).

## 4. Pruebas de humo (una pelicula, una serie, un canal al azar)

```powershell
# 1) salud y catalogo
curl.exe -s -m 30 -A "TavoTV" "https://chuper.dpdns.org/debug/xuper"
curl.exe -s -m 60 -A "TavoTV" -o "$env:TEMPm.json" -w "%{http_code} %{size_download}" "https://chuper.dpdns.org/catalog/movie/chuperpicantetv_peliculas.json"
curl.exe -s -m 60 -A "TavoTV" -o "$env:TEMPs.json" -w "%{http_code} %{size_download}" "https://chuper.dpdns.org/catalog/series/chuperpicantetv_series.json"
# 2) pelicula: meta -> stream -> playlist -> segmento
curl.exe -s -m 60 -A "TavoTV" "https://chuper.dpdns.org/stream/movie/chupervod_m_73C32976855511EBA8AD001E6748F743.json"
# (usar la url devuelta) .../xuper/vod/<sid>/index.m3u8  y luego .../xuper/vod/<sid>/seg/0.ts -> 200 video/mp2t
# 3) serie: /meta/series/chupervod_s_51E8018010D843FF9EA262CBD722FB11.json -> videos[0].id -> /stream/series/<id>.json
# 4) vivo: /catalog/tv/chuperpicantetv_live.json -> primer id -> /stream/tv/<id>.json -> playlist -> primer segmento 200 video/mp2t
```

Ultima pasada OK: Audrey (chupervod_m_73C32976855511EBA8AD001E6748F743) seg/0.ts 4.19 MB; serie Tsuihou... (chupervod_s_51E8018010D843FF9EA262CBD722FB11) T1E1 -> /xuper/vod/195c38da59580d55e6c3e62a/index.m3u8; canal GH VIP S9 HD (chuperpicante_cyx_B5C85616AD2DC7C6D66A83E3) segmento 1.5 MB.

## 5. Diagnostico rapido si algo falla

```powershell
$ssh = "C:UsersCyber Tarea.sshultr_chuper"
ssh.exe -i $ssh -o BatchMode=yes -o StrictHostKeyChecking=no root@64.177.88.233 "systemctl is-active chuper-addon; journalctl -u chuper-addon --since '15 min ago' --no-pager | grep -E 'vod-catalog|vod-play|live-license|cdn-refresh|portal200001|respaldo' | tail -30; curl -s -m 15 http://127.0.0.1:8787/debug/xuper"
```

- "fichas-columna-respaldo" o "columnas-vod-respaldo" = el portal no respondio; mirar el codigo rc en el log. Si es `portal200001` otra vez: el portal volvio a rotar -> comparar con magis.js del repo XUPER-HYDRA y actualizar constantes (clave, cabeceras, versiones, hosts o flujo de sesion).
- Probador aislado sin tocar produccion: copiar el proxy a /tmp/xp-test en el VPS (`cp -a /opt/chuperpicantetv/xuper-proxy /tmp/xp-test`), subir los .js con scp y ejecutar un script node que haga `require('/tmp/xp-test/vod-catalog.js').createVodCatalog({logger})` y llame `getTab('movies',{force:true})`, `getShelveData`, `vodPlay.getPlay`.
- Despliegue: editar en local (C:\Users\Cyber Tarea\OpenUncensored\.work-xuper o repo), `node --check`, scp a /opt/chuperpicantetv/xuper-proxy/, `node --check` en el VPS, `systemctl restart chuper-addon`, esperar ~8 s y correr las pruebas de humo. Despues copiar al repo y push.
- No usar apply_patch para estos .js (falla por CRLF): editar con scripts Node/PowerShell.

## 6. Cloudflare: lo que ya se probo

- Con la zona activa y las reglas puestas, **todo responde `cf-cache-status: DYNAMIC`** (incluso una regla temporal solo para /logo.svg). La regla si existe en el ruleset y las versiones se aplican; es comportamiento de la zona Free (reportes 2026 en el foro de Cloudflare). No bloquea la reproduccion; el VPS sirve los segmentos.
- Si algun dia cachea: la ruta VOD lleva un `sid` por sesion, asi que la cache no se compartiria entre clientes; haria falta una ruta estable por contentId.
- Administrar Cloudflare por API sin token: Brave con `--remote-debugging-port=9222` y la pestana de dash.cloudflare.com abierta; `node "$env:TEMP\cfx3.mjs" <METHOD> <path> [bodyFile|-] [outFile]` (poner `-` si no hay cuerpo; el outFile empieza con la linea de estado HTTP). Ej.: PUT a `/api/v4/zones/e20a28e1abcb1b69650b5e1367ad8564/rulesets/phases/http_request_cache_settings/entrypoint` con `{"rules":[...]}` (reemplaza todas las reglas; mandar siempre las 3).
- DigitalPlat: cuenta jhdez171108-bit (login GitHub), dominio chuper.dpdns.org; issue abierto y resuelto en DigitalPlatDev/FreeDomain-Issues#1141.

## 7. Preferencias del usuario

- Habla espanol; respuestas cortas y directas; quiere resultados hechos, no instrucciones largas.
- Windows con PowerShell (no bash). Node disponible.
- No gastar en servicios nuevos: dominio gratis (DigitalPlat), Cloudflare Free, VPS actual. No renovar jinchonichaserver.shop.
- En el addon prueba 1 pelicula, 1 serie y 1 canal al azar, no todo uno por uno.
- El vivo se prueba simulando al reproductor 60-90 s por el dominio (ver 3.1), no solo pidiendo un segmento.
