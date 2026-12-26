# CHUPERPICANTETV

Addon de Stremio dedicado exclusivamente a TV en vivo.

## Publicación
Este repositorio publica una versión estática mediante GitHub Pages. Pages sirve archivos estáticos: manifiesto, catálogo y metadatos. **No ejecuta procesos Node.js persistentes, proxy HLS dinámico ni renovadores de licencia**.

## Estado actual
- Estructura inicial del addon Stremio.
- Solo tipo `tv`; no incluye películas ni series.
- Catálogo de origen debe ser incorporado en `data/channels.json` después de revisar los derechos y retirar tokens, licencias, sesiones y credenciales.
- Los streams requieren URLs directas públicas/autorizadas. Las URLs firmadas o dependientes de sesión deben resolverse en un backend autorizado; no se publican aquí.

## Activar GitHub Pages
En Settings → Pages → Build and deployment, seleccionar **GitHub Actions**. El workflow `.github/workflows/pages.yml` publica `site/`.

## Manifiesto
Tras completar la primera publicación:
`https://jhdez171108-bit.github.io/CHUPERPICANTETV/manifest.json`

## Importante
La presencia de módulos proxy en el ZIP Xuper no significa que exista un proxy público. Son módulos de servidor Node.js que dependen de sesiones, firmas y licencias. No se han copiado credenciales ni licencias del proveedor a este repositorio público.
