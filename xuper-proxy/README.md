# Backend proxy PortalCore — Xuper Web

Backend propio (Node, sin dependencias) que sirve el frontend estático y
reenvía las peticiones PortalCore a los dos portales recuperados de
Xuper 4.34.4. El navegador habla **solo en misma-origen** con este backend,
así que Chromium nunca realiza una llamada cross-origin; no existe CORS para
la aplicación del modo normal.

```text
Chromium (Xuper Web)
     |
     | same-origin http://127.0.0.1:8787
     v
node xuper-proxy/server.js
     |
     +--> Capa de datos locales (sesión, catálogo TV, VOD y reproducción por software)
     |
     +--> Portal principal  https://eajmnp.hcgv1dt8.com   (par legacy vigente)
     +--> Portal respaldo   https://krdwvd.swcaw7qx.com
```

La capa de datos locales (ver «Capa de datos locales» más abajo) resuelve las
rutas de sesión/catálogo antes que el relay; el resto de rutas sigue viajando a
los portales de la cadena.

## Inicio

```powershell
node xuper-proxy\server.js
# abrir la app:  http://127.0.0.1:8787/index.html
```

El mismo proceso sirve estáticos (raíz `../xuper-web`) y el ramal del proxy
en el único origen `http://<host>:8787`.

## Configuración por variables de entorno

| Variable | Por defecto | Significado |
|---|---|---|
| `XUPER_PROXY_PORT` | `8787` | Puerto HTTP del backend. |
| `XUPER_PROXY_BIND` | `127.0.0.1` | Dirección de escucha. Usa `0.0.0.0` solo si el backend está en una LAN confiable (TV Tizen lo necesitaría). |
| `XUPER_PROXY_PORTAL_MAIN` | `https://eajmnp.hcgv1dt8.com` | Portal principal (par legacy vigente; no cambiar salvo decisión del operador). |
| `XUPER_PROXY_PORTAL_BACKUP` | `https://krdwvd.swcaw7qx.com` | Portal de respaldo. |
| `XUPER_PROXY_STATIC_ROOT` | `../xuper-web` | Raíz de ficheros estáticos. |
| `XUPER_PROXY_LOCAL_PORTAL` | `true` | Activa la capa de datos locales (sesión local, TV, catálogo VOD y reproducción VOD por software). `false`/`0`/`no`/`off` la desactiva y deja el relay puro. |
| `XUPER_PROXY_CDN_REFRESH` | `true` | Renueva la autorización del CDN de vivo cada ~2 h repitiendo `v8/active` + `v15/getSlbInfo` con la identidad del terminal (solo en memoria). `false` deja la captura fija de `slb-live.json`. |
| `XUPER_PROXY_VOD_REFRESH` | `true` | Pide el catálogo VOD actualizado al portal por software (`getNextColumns` de las seis pestañas, `v3/getShelveData` paginado y `v4/getItemData`) con caché TTL en memoria. `false` sirve solo la captura local `vod-catalogo.json`. |
| `XUPER_PROXY_VOD_PLAY_REFRESH` | `true` | Renueva por software las pistas/licencias VOD (`v10/startPlayVOD`, por título o episodio) y la CDN «vod» (`v14/getSlbInfo`) con caché en memoria. `false` deja las fichas en modo solo catálogo y `v10/startPlayVOD` responde `VOD_SOLO_CATALOGO`. |
| `XUPER_PROXY_LIVE_REFRESH` | `true` | Renueva catálogo y licencias de TV en vivo por software (`v8/active` + `v6/getLiveData` y `v4/startPlayLive` por canal) con caché en memoria. `false` sirve solo la captura local `catalogo-live-clean.json`. |
| `XUPER_PROXY_IMAGES` | `true` | Activa la ruta de miniaturas de portadas `/xuper/image` (descarga única, recorte/recodificado JPEG y caché memoria+disco). `false` la desactiva y el front usa la URL original del portal. |
| `XUPER_PROXY_IMAGE_CACHE_DIR` | carpeta temporal del sistema + `xuper-image-cache` | Carpeta de la caché en disco de miniaturas (TTL 7 días, tope 256 MiB, poda al escribir). |
| `XUPER_PROXY_VOD_DISK_DIR` | `/var/cache/chuper-vod` en Linux (carpeta temporal + `xuper-vod-cache` en otros) | Carpeta de la caché en disco de trozos VOD compartida entre clientes (clave por contentId + tamaño + troceado + índice, nunca por URL firmada). Vacío o `0` la desactiva. |
| `XUPER_PROXY_VOD_DISK_BYTES` | `8589934592` (8 GiB) | Tope de la caché en disco de trozos VOD; al superarlo se expulsan los trozos menos usados (LRU). |
| `XUPER_PROXY_IMAGE_MIRRORS` | `cftpbe.39114gi1.com,rsoinrbinevu.sk2udp5ku.com,joqotx.p27i1en9.com` | Hosts espejo del propio portal para reintentar pósters cuyo host original no responde (lista separada por comas; vacío = sin espejos). |
| `XUPER_PROXY_REQUEST_BODY_LIMIT` | `262144` (256 KiB) | Límite de tamaño del cuerpo entrante. Responde 413 y no toca el upstream. |
| `XUPER_PROXY_RESPONSE_BODY_LIMIT` | `4194304` (4 MiB) | Límite del cuerpo upstream. Responde 502; nunca reenvía una respuesta truncada. |
| `XUPER_PROXY_UPSTREAM_TIMEOUT` | `25000` ms | Timeout por intento upstream (espeja el timeout del XHR de la app). |
| `XUPER_PROXY_DCS_ENABLED` | `true` | Resolución DCS server-side: el proxy ejecuta el handshake N1/V1 de la app real para descubrir los portales actuales del operador. |
| `XUPER_PROXY_DCS_REFRESH_MS` | `900000` (15 min) | Ventana de reutilización del par dinámico resuelto por DCS (debe ser `>= 1000`). |

Producción exige orígenes `https://` exactos: la validación rechaza cualquier
`http://` salvo `http://127.0.0.1:<puerto>`, admitido únicamente para el
harness de pruebas unitarias (`tests/proxy.test.js`).

### Resolución DCS en el servidor (cadena dinámica de portales)

La app real 4.34.4 nunca habla "a ciegas" con las hosts fijas del portal: al
arrancar ejecuta el handshake DCS (N1 ? V1; `v2/a.java` + `b3/e.java` +
`z2/a.java`) contra el par semilla y la respuesta `LogResult` le entrega los
dominios **actuales** por negocio (`business_entry: "portal"`). El proxy
replica ese handshake en el módulo `dcs-resolver.js`:

1. `POST {portal}/n1/{fake1}/{fake2}` y `POST {portal}/v1/{fake1}/{fake2}`,
   `Content-Type: application/json;charset=utf-8`, header `ETag` (literal del
   okgo `HEAD_KEY_E_TAG`), cuerpo `{"s": "<AES-CBC b64>", "status": 0}`
   (clave AES-128 `b972E8a5A4e0e8Ff`, IV aleatorio antepuesto, `c3/a.java`)
   y segmentos fake aleatorios de las listas fijas de `c3/k.java`.
2. Identidad de instalación limpia: `sn`/`auth`/`user_*` vacíos,
   `apk "com.android.msandroid"` (adaptador de producto único `j7/a.java`,
   build MAGIS), `apk_ver "43404"`, `spkg_ver "11"`, `gateway_mac ""`,
   `reserve1` MAC, `entry_type "all"`, `type 1`, `open_num` ausente (Gson
   omite nulls). No se envía identidad de usuario real: el handshake no la
   necesita.
3. `ETag` evoluciona como en la app: MD5 del JSON **plano** del log previo
   del mismo tipo (`"n1_log"` para N1, `"log"` para V1; `c3.g.a()` descifra
   al leer y `v2.a s()` hashea ese texto), vacío en primera instancia.
4. La respuesta V1 entrega el par de portales por DCS (verificado en vivo:
   `eajmnp.hcgv1dt8.com` principal / `krdwvd.swcaw7qx.com` respaldo; las
   semillas `fuxok`/`mptec` siguen aceptando el handshake).
5. Reglas de respaldo del handshake: se reintenta en la host semilla de
   respaldo ante fallo de red/timeout/HTTP distinto de la lista
   `304/500/404/400/506/401` (regla de `z2.a onErrorResumeNext`). Ante fallo
   total del handshake se baja al par fijo `XUPER_PROXY_PORTAL_*`, que
   refleja el comportamiento de `v2.a c()` al volver al par embebido; tras el
   fallo hay un cooldown de 60 s antes de reintentar DCS.

El cliente no cambia: sigue enviando URLs relativas y el upstream lo decide
el servidor. Cada respuesta del proxy añade el header
`X-Xuper-Portal-Source: dcs|fixed` para inspeccionar la fuente de la cadena.

## Capa de datos locales (sesión + catálogo TV real capturado)

El operador convive con dos generaciones de servicio. La legacy
(`eajmnp`/`krdwvd`) contesta al probe pero devuelve `data:null` para el
catálogo; la nueva (build 49920, portal `masnew`) solo atiende al APK real con
su forma exacta (cookies `d=`/`s=` + form-urlencoded). Para que el port web
sea funcional sin simular negocio, `local-portal.js` resuelve localmente las
rutas de sesión y catálogo con material **real capturado del APK 49920**:

- **Sesión**: `config/get`, `v3/snToken`, `v8/active` y `v8/login` entregan la
  identidad capturada del terminal (`userId`, `portalCode masnew`, SN) y un
  token de sesión opaco por proceso. El login local acepta la cuenta y la
  devuelve en `userName`; la contraseña no se lee, no se guarda y no se
  registra en logs.
- **Catálogo**: `getNextColumns`, `getHome`, `v6/v7/getLiveData`,
  `v3/getProgram` sirven la columna live real (`columnId 76182`). Con
  `XUPER_PROXY_LIVE_REFRESH` activo (por defecto), `v6/v7/getLiveData` pide el
  catálogo completo actualizado al portal (`v6/getLiveData`, 3000 por página;
  1036 canales y 2146 direcciones con licencias vigentes en la última prueba)
  y lo mantiene en memoria; si el portal falla, se sirve la captura local de
  **1034 canales** (`tools/region-dumped/catalogo-live-clean.json`), sin
  deduplicar ni inventar campos. El catálogo VOD de las seis pestañas se pide
  actualizado al portal por software cuando `XUPER_PROXY_VOD_REFRESH` está
  activo (ver «VOD local» más abajo).
- **Play**: `v4/v5/startPlayLive` devuelve una señal fresca
  `{playCode, license}` pedida al portal (`v4/startPlayLive`, caché 30 min por
  canal) cuando `XUPER_PROXY_LIVE_REFRESH` está activo; si el portal falla, usa
  la señal capturada del canal. `v10/startPlayVOD` devuelve las pistas y
  licencias vigentes del título o episodio pedido (`vod-play.js`) cuando
  `XUPER_PROXY_VOD_PLAY_REFRESH` está activo; sin ese renovador responde
  `VOD_SOLO_CATALOGO`. `v14/v15/getSlbInfo` entrega las entradas CDN «live»
  del renovador (`cdn-refresh.js`) o la capturada
  (`tools/region-dumped/slb-live.json`) y, con reproducción VOD activa, añade
  las entradas CDN «vod» del renovador `vod-play.js`. El resto del pipeline
  (firma `sign_o3`, sesión `/xuper/live/*` y la pasarela `/xuper/vod/*`) es el
  existente.
  - La entrada que sirve es `sign_type=cfl`/`link=cf`/`tag=free`
    (`aluve.rdgqkfxio.com` y respaldo `niguof.vynbszicd.com`, rutas
    `/live/<playCode>.m3u8`). Las `sign_type=cs`
    (`auuy2136a…`, `qdcv…`, `uefy…`) responden 403 de Cloudflare incluso
    sin auth y no se usan.
  - La captura local de respaldo conserva licencias antiguas (2128/2142
    direcciones con `expired≈1797723xxx` e IP de la captura; 7 canales como
    AXN HD, A&E HD, ATV, AMC HD, La Granja VIP 2 HD, GEN HD+, NBA Eventos con
    `expired` de noviembre). El renovador `live-license.js` sustituye esas
    licencias por las vigentes del portal sin emulador (ver «Licencias de TV en
    vivo» más abajo). La captura solo se usa si el portal no responde.
  - La captura vigente de `slb-live.json` es del 15-dic-2026 16:06 local
    (`expired` 16-dic 01:02 UTC, ≈4 h) y se verificó con playlist y segmento
    200. Pasado ese plazo hay que repetir la captura de memoria del APK
    (`/proc/<pid>/mem`, región `dalvik-main space`): basta extraer las
    cadenas contiguas `sign_type=cfl&…&token=<32 hex>` de las dos hosts
    `cfl` y reescribir el archivo. No se falsifican tokens ni se reescriben
    `client_ip`/`expired`.
- **Heartbeat**: `v5/heartbeat` responde `0`.

Reglas y límites:

- Las respuestas locales son `application/json; charset=utf-8` con
  `Cache-Control: no-store`; `config/get` replica `{code:200,msg:'请求成功'}`.
- El sobre 3DES del cliente solo se descifra **en memoria** para leer
  `columnCode`/`columnId`/`channelCode`; nunca se registran cuerpos, tokens,
  licencias ni cookies.
- **Los tokens CDN caducan y están atados a IP**
  (`client_ip=…&check_play_ip=true`). El CDN `cfl` caduca a las ≈4 h. Con
  `XUPER_PROXY_CDN_REFRESH` activo (por defecto), `cdn-refresh.js` repite
  `v8/active` + `v15/getSlbInfo` con la identidad del terminal al arrancar y
  a mitad del TTL (`invalidTime/2`) con jitter; las entradas viven solo en
  memoria y nunca se registran tokens. Si la renovación falla, se conserva la
  última respuesta válida y, como respaldo, `tools/region-dumped/slb-live.json`.
  Si el CDN responde `401/403`, el reproductor muestra el error real: no se
  falsifican tokens ni se reescribe `client_ip`/`expired`. La reproducción
  requiere autorización vigente del proveedor; la sesión de consulta local no
  la concede.
- Diagnóstico manual: `node xuper-proxy/cdn-refresh.js --once --detalle`
  (no imprime tokens y no persiste nada).
- El banner de arranque informa del estado:
  `datos locales: activos (1034 canales, CDN portal|capturado)` o `inactivos`,
  y `CDN vivo: renovador automático activo`. Los logs de `getSlbInfo` indican
  `cdn-vigente-portal`, `cdn-caducado-capturado` o `sin-cdn`.
- En Chromium se responde un shim vacío a
  `/$WEBAPIS/webapis/webapis.js` (en Tizen lo resuelve el runtime del TV) para
  no ensuciar la consola con un 404; el shim **no** define `webapis`.

Con `XUPER_PROXY_LOCAL_PORTAL=false` la capa se desactiva por completo y todas
las rutas vuelven al relay puro de los portales.

### Licencias de TV en vivo: catálogo y señal renovados por software

Las licencias de `liveAddressList[]` de la captura local ya estaban caducadas
(su campo `license` lleva `&expired=<unix>` y el `playCode` también cambia al
renovar). Con `XUPER_PROXY_LIVE_REFRESH` activo (por defecto), el módulo
`live-license.js` las renueva contra el portal con la misma identidad software
y el mismo sobre 3DES que `cdn-refresh.js`, sin emulador:

- `v8/active` → sesión de terminal en memoria (se renueva una vez si el portal
  devuelve un código de sesión caducada; nunca se escribe a disco ni a logs).
- `v6/getLiveData` con `columnId: 76182`, `pageSize: 3000` y `pageNum`
  paginado (envía `dataVersion`/`expireTimeStr` para actualización condicional
  y acepta `returnCode 304`) → catálogo completo `channelList` con
  `liveAddressList` y licencias vigentes. La respuesta se proyecta a los campos
  públicos conocidos del canal y a los seis campos de `LiveAddress`
  (`playCode`, `license`, `cdnType`, `quality`, `tag`, `AVFormat`); se
  descartan campos internos y pósters con query o sin HTTP(S).
- Caché del catálogo en memoria con TTL de 6 h y caducidad real de las
  licencias con margen de 30 min; el temporizador de fondo solo consulta al
  portal cuando el catálogo ya caducó. `local-portal` expone `v6/v7/getLiveData`
  con `dataVersion`, `expireTimeStr` y `channelListTotalSize`; si el portal
  falla, sirve la captura local de 1034 canales.
- `v4/startPlayLive` con `type: "1"`, `channelCode` y `columnId` del canal
  (por defecto `76182` si falta o no es un entero positivo) → `liveAddressList`
  con `playCode` y `license` frescos. Caché de 30 min por canal, deduplicación
  de peticiones concurrentes y respaldo a la última licencia o a la del
  catálogo si el portal rechaza el canal. `local-portal` v4/v5 devuelve esa
  señal y cae a la captura estática si todo falla.
- Playlist propia con ventana deslizante (`live-stream.js`): el manifiesto del portal trae solo 6 segmentos (~30 s) y en ECDF salta `MEDIA-SEQUENCE` (+2140) y a veces retrocede; el firmador guarda los ultimos 12 segmentos vistos (`LIVE_WINDOW_SEGMENTS`), numera cada uno con +1 correlativo y sirve la playlist desde su propia ventana. El CDN conserva los segmentos varios minutos, de modo que los que ya salieron del manifiesto siguen respondiendo. Las sesiones con `EXT-X-KEY/MAP/BYTERANGE/DISCONTINUITY/I-FRAMES-ONLY` usan el camino anterior (playlist reescrita con secuencia continua).
- Privacidad: tokens, licencias y `playCode` viven solo en memoria; los logs
  registran recuentos, milisegundos y fecha de caducidad, nunca su contenido;
  `status()` tampoco expone secretos. `XUPER_PROXY_LIVE_REFRESH=false` vuelve a
  la captura local.

Verificación en vivo por el proxy local (16 diciembre 2026): `v6/getLiveData`
devolvió `returnCode 0` con 1036 canales, 2146 direcciones y caducidad
`2026-12-24T01:15:57Z`; `v4/startPlayLive` sobre A&E HD devolvió 2 direcciones
con licencia nueva (`expired 2026-12-24T03:03:00Z`, distinta de la capturada y
ya caducada), y la segunda llamada salió de caché; la reproducción de extremo a
extremo por `/xuper/live/*` respondió `openstream` 200, playlist 200 (6 líneas)
y segmento 200 (1,7 MB). `err.log` vacío y logs sin tokens ni licencias.

### VOD local: catálogo y reproducción renovados por software

Con `XUPER_PROXY_VOD_REFRESH` activo (por defecto), el módulo `vod-catalog.js`
pide el catálogo **actualizado** al portal con la misma identidad de terminal y
el mismo sobre 3DES que `cdn-refresh.js`:

- `v8/active` → sesión de consulta en memoria (se renueva si el portal la
  invalida; nunca se persiste ni se registra en logs).
- `getNextColumns` de cada pestaña (`featured`, `movies`, `series`, `kids`,
  `anime`, `explorar`), paginado hasta `totalSize`. Las filas con
  `aggregationList` (subcolumnas como Minions, Kung Fu Panda, Toy Story) se
  completan con `v3/getShelveData`.
- `v3/getShelveData` para expandir una fila: `columnId`, `columnType: "2"`,
  `pageNum`, `pageSize` (máximo real 100; el proxy lo recorta) y
  `numDisplay`/`encryptVersion`. Devuelve `assetList`, `assetListTotalSize`,
  `hasMore` y `version`.
- `v4/getItemData` para la ficha completa; conserva el `type` real del portal
  (`1` película, `0` serie en las filas; la ficha de una serie puede devolver
  `2`) y proyecta los episodios de `simpleProgramList` (`contentId`, `name`,
  `seriesNumber`, `duration`, `quality`, `posterUrl` seguro) y las temporadas
  de `sameSeasonSeriesList` (`contentId`, `seasonNumber`, `name`/`posterUrl`
  si existen).

Reglas del catálogo:

- La superficie expuesta es una proyección explícita: solo metadatos
  (`contentId`, `name`, `type`, `programType`/`contentType`, `alias`, `tags`,
  `description`, `actorDisplay`, `director`, `duration`, `score`,
  `releaseTime`, etc.), `posterUrl` HTTPS de `/public/images/...` sin query y
  los episodios/temporadas públicos ya citados. Se descartan `mediaCode`,
  `license`, `authInfoList` y cualquier campo interno de pistas o de la ficha.
- Sin reproducción VOD (renovador ausente o `XUPER_PROXY_VOD_PLAY_REFRESH=false`)
  las fichas se marcan `catalogOnly: true`, el catálogo lo indica en
  `v3/getShelveData`, y `v10/startPlayVOD` responde `VOD_SOLO_CATALOGO` sin
  reenviar la solicitud ni inventar licencias. Con reproducción activa esos
  campos `catalogOnly` desaparecen de filas, páginas y fichas.
- Caché en memoria con TTL: 10 min por pestaña y por ficha, 5 min por página de
  fila; las peticiones concurrentes de la misma clave comparten una consulta.
  Las pestañas ya pedidas se refrescan cada 15 min.
- Si el portal falla o responde un error de negocio, se usa la caché previa si
  existe o la captura estática `tools/region-dumped/vod-catalogo.json` (20
  fichas, parcial) como último respaldo. Si el archivo falta o no se puede
  leer, la consulta devuelve una lista vacía; no se usan datos de
  demostración.
- El front pide las filas con `getNextColumns` y añade una tarjeta «Ver todo»
  por fila para abrir el catálogo completo paginado con `v3/getShelveData`
  (50 fichas por página), evitando volcar columnas de decenas de miles de
  fichas en una sola respuesta (p. ej. «All movies» 32 019 fichas). El botón
  Return cierra primero el navegador de fila y luego la pestaña.
- Con `XUPER_PROXY_VOD_REFRESH=false` se sirve solo la captura estática;
  `v3/getShelveData` sigue paginando sobre ella.

### Reproducción VOD por software (`vod-play.js`)

Con `XUPER_PROXY_VOD_PLAY_REFRESH` activo (por defecto), `vod-play.js` resuelve
la reproducción con la misma sesión software y el mismo contrato confirmado en
el APK 49920:

- `v10/startPlayVOD` (`columnId: 0`, `contentId`, `seriesContentId`,
  `type: "1"`, `startTime: 0`, `authType: ""`) devuelve las pistas de
  `episodeList[].totalMovieList[].movieList[]` (`contentId`, `videoFormat`,
  `encodeFormat`, `quality`, `audioInfo`, `licenseList[].{license, tag}`).
  En una serie se envía el `contentId` del episodio y el `seriesContentId` de
  la serie; en una película `seriesContentId` va vacío.
- `v14/getSlbInfo` (`type: "merge"`, `encMediaSupported: 1`,
  `liveCodeList: ["masnew_live"]`, `appParams: ""`, `pipFlag: "0"`) aporta las
  entradas CDN `tag: "vod"` con `main_addr`, `spared_addr` y
  `url_list[].{tag, sign_type, url}`. `local-portal.js` fusiona estas entradas
  con las CDN «live» ya existentes en `v14/v15/getSlbInfo`; si el portal no
  entrega la CDN VOD, conserva solo la de vivo sin inventar entradas.
- Proyección explícita: solo salen los campos públicos enumerados; se
  descartan los campos internos del portal. Las licencias y `Content-Auth`
  viven solo en memoria y nunca se escriben a disco ni a logs.
- Caché: pistas por `contentId|seriesContentId` con TTL de 30 min acotado por
  la caducidad `expired` de la licencia (margen de 5 min); CDN VOD con TTL de
  30 min acotado por `invalidTime` y por la caducidad de la URL. Las peticiones
  concurrentes se deduplican y, si el portal falla, se devuelve la última
  copia en memoria marcada como obsoleta. Si no hay copia, `local-portal.js`
  responde `VOD_NO_DISPONIBLE` de forma honesta.
- La pasarela VOD existente (`/xuper/vod/openstream`, `/xuper/vod/s/<token>`)
  construye las copias `{main_addr|spared_addr}/vod/{contentId}_media.{ext}`
  con las licencias y `Content-Auth` recibidos. El CDN real sirve TS H.265
  aunque se pida la variante `.mp4`; `vod-stream.js` lo detecta y responde
  `kind: "direct"` o el HLS TS que corresponda.
- Logs y `status()` sin tokens, licencias, `Content-Auth` ni `contentId`:
  solo recuentos de pistas/CDN, fechas de caducidad y estados.

Límites honestos: las licencias y URLs las emite el portal y el CDN puede
rechazarlas (`401/403`) si caducan o cambian; no se falsifican tokens ni se
reescriben `client_ip`/`expired`. Sin red o con el renovador desactivado, el
catálogo sigue disponible en modo solo consulta y la reproducción falla con
el error real. Con `XUPER_PROXY_LOCAL_PORTAL=false` se conserva el flujo de
reproducción del portal por relay, sin asumir que la conexión a `masnew`
funciona.

### Miniaturas de portadas: `/xuper/image` (caché + recodificado JPEG)

Los pósters reales del portal son PNG de 1920×1080 de 2–5 MiB (algunos hosts
responden `image/jpg` pero el contenido es PNG) que la UI pinta en tarjetas de
240×362; el CDN ignora todos los parámetros de resize probados
(`x-oss-process`, `imageView2`, `imageMogr2`, `w`, `width`). Además, parte de
los hosts de póster rotan a nombres que no resuelven por DNS (`ENOTFOUND`).
Descargar una búsqueda de 30 resultados suponía ~50–90 MiB y dejar tarjetas
vacías.

Con `XUPER_PROXY_IMAGES` activo (por defecto), `image-cache.js` + `image-codec.js`
sirven en misma-origen:

- `GET|HEAD /xuper/image?url=<póster>&w=<ancho>&h=<alto>[&q=<40..90>]`.
- Validación estricta de la URL fuente: solo `https://<host>/public/images/<archivo>`
  sin query, puerto, credenciales, IP literal ni localhost (misma expresión que
  `vod-catalog.js`); parámetros `w`/`h` entre 16 y 1600 y tope de píxeles.
- Descarga única con timeout, tope de 12 MiB y sin seguir redirecciones; si el
  host original falla (DNS, red, HTTP o contenido no imagen) reintenta la misma
  ruta en los espejos conocidos del portal. Los hosts sanos se recuerdan en
  memoria (MRU) y los caídos entran en enfriamiento de 10 min. Los espejos
  iniciales son hosts de póster observados en el propio catálogo y se pueden
  cambiar con `XUPER_PROXY_IMAGE_MIRRORS`.
- Recorte central «cover» + reducción por área + JPEG base 4:2:0 con calidad
  72 (tablas Huffman/cuantización estándar Annex K). Sin dependencias externas:
  `zlib` para inflar el PNG y codificador JPEG en JavaScript puro. Los JPEG,
  WebP o GIF ya ligeros se sirven tal cual; si un PNG no se puede decodificar
  (p. ej. entrelazado o 16 bits) se devuelve el original para no perder la
  imagen.
- Caché en memoria (LRU 48 MiB) y en disco (`XUPER_PROXY_IMAGE_CACHE_DIR`, TTL
  7 días, tope 256 MiB con poda), single-flight por miniatura, cola de
  conversión que cede el event loop entre imágenes (~100 ms de CPU por PNG, sin
  bloquear el resto de peticiones) y ETag con `If-None-Match` → `304`.
  `Cache-Control: public, max-age=604800, immutable`.
- Logs solo con estado, origen de caché (`memoria`/`disco`/`nuevo`), ordinal de
  intento, ms, bytes y tamaño; nunca URL, host, archivo ni consulta. No hay
  secretos: solo se piden pósters públicos.
- El front (`dom.js` `posterThumbUrl`) usa `/xuper/image` en tarjetas VOD
  (240×362), búsqueda (224×301), ficha (800×450, compartida por la vista previa
  y el fondo), relacionadas (168×254) e historial (214×288) solo cuando
  `XuperAPI.usesLocalApi()` es true (adaptador web). En el widget Tizen sin
  proxy local y para cualquier URL que no sea póster se conserva la URL
  original. El historial sigue guardando la URL original del portal.

Medición real (18 diciembre 2026, búsqueda «amor», 30 resultados): antes 17
pósters descargaban 48 761 098 bytes (2,87 MiB de media) y 13 fallaban por DNS;
después los 30 cargan por `/xuper/image` con 351 556 bytes en total (11,7 KB de
media, máx. 20,3 KB), 30/30 `naturalWidth > 0` y cero errores; la primera
petición fría de un póster de 4,03 MiB tardó 528 ms (13 924 bytes, 240×362), la
segunda 2 ms desde memoria y la ficha 800×450 salió en 61 547 bytes.

**Límite honesto:** los pósters que ya son JPEG pequeño se sirven sin
recodificar (no hay decodificador JPEG en JS puro), así que conservan su tamaño
original (~200–260 KiB) aunque se pinten en miniatura; siguen siendo mucho más
ligeros que los PNG de 2–5 MiB.

## Ejecutar frontend + proxy juntos

Todo está integrado en el proceso único:

1. `node xuper-proxy\server.js`
2. La app (`/index.html`) arranca con el adaptador web, que declara
   `capabilities.portalProxy = true`, y `xuper_api.js` envía **una** petición
   same-origin por llamada PortalCore (`/api/portalCore/<ruta>`).
3. El backend elige upstream (principal, luego respaldo) y aplica el contrato
   de fallback recuperado.

Comprobación rápida sin navegador:

```powershell
curl.exe -i -X POST http://127.0.0.1:8787/api/portalCore/config/get `
  -H "Content-Type: application/json;charset=utf-8" -d "{}"
# 200 + {"returnCode":"portal200001",...} + X-Xuper-Portal: main
# (con el sobre fiel de la app, la misma ruta responde {"code":200,"msg":"请求成功"})
```

## Rutas que expone el frontend

Solo los métodos/rutas del contrato PortalCore. Cualquier otra ruta se
responde 404/405 sin contactar el upstream:

- Mapa de autenticación (`js/core/portal_contracts.js`):
  `POST /api/portalCore/terminalAuth`, `/v8/active`, `/v8/login`, `/v3/snToken`.
- Rutas literales recuperadas (`js/api/xuper_api.js`): `config/get` (la sonda
  de arranque, `ConfigBean("ApkConfig", appId)` de `bc/f.java:128`),
  `delFavorite`, `getFavorite`, `getHome`, `getNextColumns`,
  `getPerson`, `getSubscribe`, `v10/startPlayVOD`, `v14/getSlbInfo` (señal y
  CDN del play, la variante «merge» usada en vivo por el cliente de
  referencia),
  `v2/addFavorite`, `v3/getColumnContents`, `v3/getColumnRecommendResource`,
  `v3/getProgram`, `v3/searchByName`, `v4/getItemData`, `v4/startPlayLive`,
  `v5/heartbeat`, `v5/loginOut`, `v6/getLiveData`, `v9/getAuthInfo`.

Además de PortalCore, el backend expone la pasarela de señal
`/xuper/live/*` y `/xuper/vod/*` y la ruta de miniaturas `GET|HEAD|OPTIONS
/xuper/image` (misma-origen, resuelta antes del estático).

Total: 24 rutas. Quedó fuera `getBaseTime`: pertenece al flujo de cambio de
contraseña de la APK (`ac/h2`, con delta de reloj), no es una sonda de
arranque y el gateway responde `30020400 "params invalid"` a toda variante
probada pre-sesión (`probe-portal-commons.js` P0-P8), de modo que el
frontend dejó de usarla. La lista vive en `xuper-proxy/config.js`
(`KNOWN_ROUTES`) y hay pruebas de paridad que la comparan con el frontend.

## Contrato de fallback (idéntico a la app)

- Se reintenta en el respaldo ante: error de red, timeout y `HTTP 502/503/504`.
- No se reintenta ante `401/403`, errores de autenticación ni de contrato.
  El cliente decide qué hacer con la respuesta tal cual.
- Los códigos de portal pasan intactos (p. ej. `portal200001`).
- Agotados los dos portales, el backend responde `502` con
  `{"returnCode":"502","errorMessage":"El proxy no pudo retransmitir..."}`.
  La app lo mapea al estado `portal_unreachable` (mismo significado que el
  error de red directo).
- Cada respuesta lleva `X-Xuper-Portal` (upstream usado, `main`/`backup`),
  `X-Xuper-Attempts` (número de intentos) y
  `X-Xuper-Portal-Source` (`dcs` cuando la cadena la resolvió DCS, `fixed`
  cuando se usó el par fijo semilla).

## Seguridad

- Proxy cerrado: el upstream lo decide el servidor (par fijo configurado o
  par resuelto por DCS en el proceso); el cliente no puede indicarlo (ni por
  URL absoluta, ni por query, ni por cabeceras
  `X-Forwarded-*`: el matching exacto contra la lista de contratos hace que
  ninguna de esas vías sea válida). Los hosts que DCS entrega se validan con
  el mismo origen-regex que las fijas: solo `https://` de host exacto y
  permitido; una respuesta DCS maliciosa o malformada baja al par fijo.
- Solo `POST` y solo las 24 rutas del contrato. URLs absolute-form, query
  strings y traversal (`../`, `%2e%2e`) no coinciden con la lista exacta.
- HTTPS upstream con verificación TLS estándar (nunca
  `rejectUnauthorized:false`).
- Cabeceras upstream filtradas por allowlist (`content-type`,
  `cache-control`, `apk`, `apkver`, `processresult`, `needencrypt`,
  `spkgver`); `Origin`, `Cookie` y `X-Forwarded-*` del navegador se descartan.
  Hacia el cliente solo viaja `content-type`.
- `Cache-Control: no-store, no-cache, must-revalidate` en toda respuesta:
  nada de auth ni sesiones se guarda en caché ni en el proxy.
- `Content-Type` refleja el del portal y, en los sobres de error generados
  por el proxy, siempre declara `;charset=utf-8`: ningún cliente puede
  inferir una codificación legacy (Latin-1/CP1252) y obtener mojibake.
- Límites de tamaño (413 request / 502 response) y timeouts de upstream.
- Log mínimo sin credenciales: `[portalcore] {ruta} via {portal}
  ({fuente: dcs|fixed}) status={estado} ms={ms} bytes={n}`. Cuerpos, tokens y
  datos de identidad nunca llegan a la función de log.
- `/xuper/image` solo acepta URLs de póster del portal (https, sin query,
  puerto, credenciales, IP ni localhost), no sigue redirecciones y limita
  tiempo/tamaño. Sus logs nunca incluyen URL, host ni nombre de archivo, y la
  caché en disco guarda solo miniaturas bajo hash (nunca la URL).

## Pruebas

 ```powershell
node xuper-proxy\tests\proxy.test.js             # 28 pruebas, por defecto
node xuper-proxy\tests\local-portal.test.js      # 50 pruebas, por defecto
node xuper-proxy\tests\live-license.test.js      # 11 pruebas, por defecto
node xuper-proxy\tests\vod-catalog.test.js       # 14 pruebas, por defecto
node xuper-proxy\tests\vod-play.test.js          # 10 pruebas, por defecto
node xuper-proxy\tests\vod-stream.test.js        # 17 grupos, por defecto
node xuper-proxy\tests\dcs-resolver.test.js      # 11 pruebas, por defecto
node xuper-proxy\tests\cdn-refresh.test.js       # 6 pruebas, por defecto
node xuper-proxy\tests\live-sign.test.js         # 7 pruebas, por defecto
node xuper-proxy\tests\live-stream.test.js       # 8 pruebas, por defecto
node xuper-proxy\tests\stream-cors.test.js       # 6 pruebas, por defecto
node xuper-proxy\tests\image-cache.test.js       # 14 pruebas, por defecto
$env:XUPER_PROXY_NETWORK_TESTS='1'
node xuper-proxy\tests\integration.network.test.js   # 3 comprobaciones de red real
```

- `proxy.test.js` levanta upstreams mock en puertos efímeros loopback: sin red
  externa, sin credenciales. Cubre enrutado, body/caché, fallback por
  `network`/`timeout`/`502/503/504`, no-fallback por `401/403/500`,
  passthrough `portal200001`, cabeceras `apk`/`apkver`, rutas/query/absolute
  form/SSRF, límites 413/502, agotamiento de ambos portales, ausencia de
  secretos en el log, passthrough de `content-type` con su charset y
  retransmisión UTF-8 byte-exacta de cuerpos con chino (regresión del
  «mojibake» visto en consola, que era un artefacto de la página de códigos
  CP1252, no de los datos) y la cadena dinámica: cadena vía provider (DCS),
  fallback main->backup dinámico, provider caído o con hosts inválidos ->
  par fijo siempre.
- `local-portal.test.js` valida la capa de datos locales con un catálogo y un
  CDN de fixture en directorio temporal (sin red ni credenciales): descifrado
  del sobre 3DES, sesión, columnas live, `startPlayLive`, CDN live y heartbeat.
  En VOD comprueba la sesión de consulta, las filas, fichas sin campos de
  señal, el modo solo catálogo sin renovador (`catalogOnly: true` y
  `VOD_SOLO_CATALOGO`), y con reproducción inyectada: pistas/licencias de
  película y serie, retirada de `catalogOnly`, fusión de CDN live+vod,
  respaldo de la CDN live si falla el VOD, error honesto `VOD_NO_DISPONIBLE` y
  logs sin valores reservados; en vivo cubre el catálogo y la señal renovados
  inyectados y el respaldo capturado.
- `vod-play.test.js` valida el renovador de reproducción VOD con transporte
  inyectado: proyección de pistas y SLB `vod`, petición de película y de serie
  por episodio, validación de identificadores, caché y TTL acotado por la
  caducidad de la licencia, deduplicación, reintento único de sesión, errores
  de negocio sin reintento, host de respaldo, caché obsoleta ante caídas y
  ausencia de secretos en logs/status.
- `live-license.test.js` valida el renovador de licencias con transporte
  inyectado: normalización de canales/direcciones, paginación de
  `v6/getLiveData`, caché y actualización condicional `304`, reintento único de
  sesión, host de respaldo, `v4/startPlayLive` por canal, deduplicación de
  concurrentes, respaldo al catálogo y ausencia de secretos en logs/status.
- `dcs-resolver.test.js` valida el resolver DCS con transporte inyectado
  (sin red externa): derivación laxa JDK de la clave, parseo del `LogResult`
  real, identidad de instalación limpia byte a byte (N1/V1 con
  `apk com.android.msandroid`), evolución de `ETag` (MD5 del JSON plano
  previo del mismo tipo), caché TTL, single-flight, fallback al par fijo con
  cooldown y la regla `z2.a` de no respaldo ante 500.
- `image-cache.test.js` cubre el proxy de miniaturas con transporte inyectado
  (sin red): validación de URL/parámetros, PNG→JPEG con recorte, cabeceras y
  ETag/304, HEAD/OPTIONS, caché en memoria y disco, single-flight, failover de
  host con espejos, contenido no imagen → 502, poda de disco y logs sin URL,
  host ni token.
- `integration.network.test.js` contacta los portales reales sin credenciales
  (POST con el sobre `{}`: `portal200001`) — sin activar ni logear.

Además, las pruebas unitarias del frontend (`xuper-web/tests/bootstrap.test.js`,
50 pruebas) incluyen el modo proxy: URL relativa única, sin reintento del
cliente y mapeo de `http_502` final a `portal_unreachable`.
`xuper-web/tests/poster_thumb.test.js` (6 comprobaciones) fija el contrato de
`posterThumbUrl`: miniaturas misma-origen con API local, URL original en Tizen
y para URLs que no son póster, y los puntos de uso en tarjetas, búsqueda,
ficha, relacionadas e historial.

## Despliegue

- **Local/Chromium**: `node xuper-proxy\server.js` y abrir
  `http://127.0.0.1:8787/index.html`.
- **Exposición remota con cloudflared (sin Workers)**: el mismo proceso Node
  se publica con un túnel `cloudflared` que apunte a
  `http://127.0.0.1:8787` (servicio `Cloudflared` del host o
  `cloudflared tunnel --url http://127.0.0.1:8787`). La app web sigue
  llamando a rutas relativas de su mismo origen; ya no existe «Backend de
  salida» ni URL de Workers en `xuper-web`. El hostname público y el ingress
  viven en Cloudflare (token gestionado fuera del repo), no en la app.
- **Red interna (preparación Tizen)**: el mismo proceso sirve la app estática
  y el proxy; ejecutar en una máquina de la LAN con
  `XUPER_PROXY_BIND=0.0.0.0` y abrir en el TV
  `http://<ip-backend>:8787/index.html`. Misma-origen también en el TV: la
  app sigue pasando por el backend sin usar cross-origin.
  - Alternativa documentada para el WGT: modo directo XHR (sin proxy) con el
    privilegio `<access origin="..."/>` del WGT — la app conserva ese camino
    exactamente igual que antes; hoy `web_adapter.js` activa
    `capabilities.portalProxy` y `tizen/platform_adapter.js` no lo hace.
- Un solo proceso → single origin → sin CORS y sin preflights.
  Cuando se fije un backend permanente, redirigir el `:80/:443` del host a
  `XUPER_PROXY_PORT` es responsabilidad del operador (el proxy no se
  autoeleva).

## Errores que siguen dependiendo del operador del portal

- `portal200001` («版本已停止使用»): política de versión del portal. Verificado
  en vivo (octubre 2026): llega cuando la petición llega a las hosts semilla
  **sin el sobre cifrado correcto** (JSON plano) o con un `appId` distinto del
  de la build real (`com.android.msandroid`). Con el sobre fiel de
  `zb/b.java`+`zb/c.java` el gate desaparece (`config/get` -> `code 200`,
  `terminalAuth`/`v3/snToken` -> `returnCode "0"`); solo queda la regla de
  negocio real `aaa100040` («terminal no registrado en el backoffice») en
  `v8/active`. El port lo trata con el mensaje de la app real (diálogo
  «Esa versión está fuera de servicio» para `portal200001`).
- `HTTP 400` del portal ante un POST sin cuerpo: comportamiento del
  operador. La app real siempre envía su sobre JSON cifrado, por lo que no le
  afecta; aparece solo en pruebas con cuerpo vacío.
- `403 Invalid CORS request` ante `OPTIONS` con `Origin`: sigue existiendo en
  los portales, pero en modo proxy es irrelevante (no hay segunda conexión
  cross-origin desde el navegador). Vuelve a ser aplicable si se usa el modo
  directo del WGT Tizen.
- Disponibilidad, DNS, expiración de certificados y cuotas del dominio:
  dependencia del operador. El proxy aplica el fallback a `respaldo` según el
  contrato y reporta `502` si ambos fallan; DCS y el par fijo reciben las
  mismas acciones.
