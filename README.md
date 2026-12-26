# CHUPERPICANTETV

Addon de Stremio dedicado exclusivamente a televisión en vivo.

## Estructura preparada
- Manifiesto Stremio: `site/manifest.json` (generado al publicar).
- Catálogo y metadatos: generados desde `data/channels.json`.
- Flujo de publicación: GitHub Actions + GitHub Pages.
- Generador: `scripts/build-pages.mjs`.
- No se incluyen películas ni series.

## Cargar el catálogo del ZIP Xuper
El archivo `data/channels.json` debe contener únicamente metadatos públicos y saneados con esta forma:
`[{ "code": "identificador", "name": "Nombre del canal", "logo": "https://..." }]`

No subir `playCode`, `license`, tokens, cookies, credenciales, sesiones ni URLs firmadas. El ZIP contiene 1,034 registros con servicio LIVE; el catálogo saneado se entrega aparte para reemplazar el archivo provisional `data/channels.json`.

## GitHub Pages
En Settings → Pages → Build and deployment, seleccionar **GitHub Actions**. Cada push a `main` ejecutará `scripts/build-pages.mjs` y publicará la carpeta `site/`.

## Manifiesto previsto
`https://jhdez171108-bit.github.io/CHUPERPICANTETV/manifest.json`

## Estado de reproducción
El ZIP incluye módulos de proxy Node.js para resolver portal, renovar sesiones/licencias y firmar/reescribir streams HLS. Esos módulos necesitan un proceso de servidor y estado de sesión. GitHub Pages solo sirve archivos estáticos; no ejecuta ese proxy. Por seguridad, no se publican licencias ni credenciales y el generador devuelve streams vacíos hasta integrar un servicio de reproducción autorizado.

**No considerar el addon listo para ver canales hasta que se conecte y pruebe el componente de reproducción.**


## Backend Stremio actualizado
El backend Node.js ahora acepta fuentes HTTPS autorizadas mediante `AUTHORIZED_LIVE_STREAMS_JSON`, incluye CORS y pruebas automatizadas. El ZIP Xuper no se publica ni se conecta a rutas privadas de autenticación/licencias. GitHub Pages publica el catálogo estático; para reproducir se debe desplegar `backend/` en un host Node.js y configurar fuentes autorizadas.

## Integración con Xuper y pruebas
Consulta [el análisis técnico Xuper → Stremio](docs/XUPER_STREMIO_INTEGRATION.md) para conocer las diferencias de autenticación entre Kino y Stremio, y el alcance de la integración segura.

Para ejecutar el backend y sus pruebas con Node.js 20 o superior:

```bash
npm test --prefix backend
npm start --prefix backend
```
