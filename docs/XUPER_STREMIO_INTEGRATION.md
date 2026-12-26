# Integración Xuper → Stremio: análisis técnico

## Hallazgo confirmado

El complemento público Xuper para Kino no es un addon Stremio convencional. Su cliente se ejecuta dentro del runtime de Kino y depende de capacidades que ese runtime proporciona, en particular una API de identidad Telegram/Kino, almacenamiento propio y permisos declarados en el manifiesto del plugin. La autenticación del cliente se realiza con un desafío del servidor y una respuesta de identidad producida por el runtime Kino.

Stremio, en cambio, solicita por HTTP el manifiesto y los recursos `catalog`, `meta` y `stream`; no ejecuta el JavaScript del plugin Kino ni proporciona `kino.identity`, `kino.storage` o los permisos del manifiesto Kino. Referencias: documentación oficial del protocolo Stremio y del SDK:
- https://stremio.github.io/stremio-addon-sdk/
- https://stremio.github.io/stremio-addon-sdk/api/responses/manifest.html

## Hallazgo del ZIP Xuper local

El ZIP contiene un servidor Node.js completo con interfaz web, proxy, catálogo, gestor de licencias LIVE y gestor de reproducción HLS. También contiene un adaptador PortalCore local que usa un perfil/identidad de terminal preconfigurado. Esa identidad local no equivale a una autenticación individual de Kino ni constituye una API pública de autenticación para clientes Stremio.

Por tanto, no se debe exponer ese adaptador de identidad local como una API pública ni trasladar credenciales, sesiones capturadas, firmas o licencias privadas a un servicio compartido. El ZIP original debe permanecer privado.

## Arquitectura de destino

1. Stremio solicita `/manifest.json`, `/catalog/tv/...`, `/meta/tv/...` y `/stream/tv/...`.
2. El backend valida el ID de canal contra el catálogo público saneado.
3. El proveedor debe autenticar al usuario mediante un mecanismo documentado y autorizado para clientes externos.
4. El adaptador obtiene una URL de reproducción válida y autorizada para ese usuario.
5. El backend responde con `{ "streams": [...] }`; si no existe autorización o fuente vigente, responde con una lista vacía.

## Bloqueo pendiente

En las fuentes examinadas no aparece un flujo público/documentado para que un cliente Stremio externo obtenga la identidad Kino ni para que un tercero intercambie esa identidad por una sesión Xuper. Sin ese contrato del proveedor, no hay una integración compatible que podamos implementar sin reproducir mecanismos privados del cliente Kino.

La vía correcta es obtener del operador Xuper una API externa o un método de autorización compatible con Stremio. Una vez disponible, el adaptador de proveedor puede implementarse sin modificar el catálogo ni los IDs.

## Estado del repositorio CHUPERPICANTETV

- Catálogo saneado: 1,034 canales, 1,034 códigos únicos.
- Manifiesto, catálogo y metadatos: implementados en el backend Node.js.
- Respuesta de streams: lista vacía por defecto; admite fuentes HTTPS autorizadas configuradas en el entorno.
- Pruebas: adaptador de streams y endpoints HTTP locales.
- GitHub Pages: solo publicación estática; no ejecuta el backend Node.js.
