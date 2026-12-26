# CHUPERPICANTETV

Addon Stremio dedicado exclusivamente a televisión en vivo.

## Publicación GitHub Pages

- Página: https://jhdez171108-bit.github.io/CHUPERPICANTETV/
- Manifiesto: https://jhdez171108-bit.github.io/CHUPERPICANTETV/manifest.json
- Catálogo: https://jhdez171108-bit.github.io/CHUPERPICANTETV/catalog/tv/chuperpicantetv_live.json

El flujo de GitHub Actions genera los archivos estáticos desde `data/channels.json` y publica la carpeta `site/`.

## Estado funcional

**Publicación de catálogo, no reproducción en vivo.** GitHub Pages solo aloja archivos estáticos. No ejecuta Node.js, no mantiene sesiones del proveedor, no renueva licencias ni firma/retransmite segmentos HLS. Por ese motivo los endpoints estáticos `stream/tv/*.json` devuelven `{"streams":[]}`.

El manifiesto puede servir para validar la instalación y visualizar el catálogo, pero no debe anunciarse como servicio de televisión reproducible hasta que exista un mecanismo externo, documentado y autorizado por el proveedor para autenticar usuarios y entregar streams.

## Seguridad

El catálogo público contiene únicamente identificadores y metadatos. No subir licencias, playCode, tokens, cookies, contraseñas, sesiones, URLs firmadas ni capturas privadas. El ZIP del proxy Xuper permanece privado y no debe publicarse en este repositorio.

## Desarrollo

Requisitos: Node.js 20 o superior.

```bash
node scripts/build-pages.mjs
node --test backend/*.test.mjs
```

GitHub Pages se configura en **Settings → Pages → Build and deployment → GitHub Actions**. El workflow `.github/workflows/pages.yml` publica automáticamente al hacer push a `main`.
