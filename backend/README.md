# CHUPERPICANTETV backend

Backend Node.js 20+ para Stremio. Conserva el catálogo existente de canales y ofrece endpoints de manifiesto, catálogo, metadatos y reproducción.

## Ejecución local

Desde la raíz del repositorio:

```bash
node backend/server.mjs
```

Variables:
- `PORT`: puerto HTTP (por defecto 8787).
- `HOST`: interfaz de escucha (por defecto 0.0.0.0).
- `ADDON_BASE_URL`: URL pública del backend, sin barra final.
- `AUTHORIZED_LIVE_STREAMS_JSON`: mapa JSON opcional de códigos de canal a URLs HTTPS de reproducción autorizadas.

Ejemplo de configuración de fuentes autorizadas (como variable de entorno; no guardar en Git):

```json
{
  "codigo_del_canal": "https://servidor-autorizado.example/canal/playlist.m3u8"
}
```

También se acepta un objeto por canal: `{"codigo_del_canal":{"url":"https://...","title":"Canal HD"}}`.

## Endpoints Stremio

- `GET /health`
- `GET /manifest.json`
- `GET /catalog/tv/chuperpicantetv_live.json`
- `GET /meta/tv/:id.json`
- `GET /stream/tv/:id.json`

CORS está habilitado para clientes compatibles. El catálogo se lee desde `data/channels.json`; los identificadores se generan de forma estable a partir del campo `code`.

## Integración de reproducción y límites

El adaptador solo devuelve URLs HTTPS explícitas que el operador haya configurado y esté autorizado a distribuir. Rechaza URLs con credenciales incrustadas y destinos locales/privados. Si un canal no tiene una fuente autorizada configurada, devuelve `{"streams":[]}`; no inventa enlaces ni publica credenciales.

Este backend no integra ni expone sesiones privadas, identidades de dispositivos, cookies, tokens, firmas o licencias del portal del ZIP Xuper. Esos módulos no se deben trasladar a un servicio público ni usar para eludir controles de acceso.

GitHub Pages solo publica archivos estáticos y no puede ejecutar este backend Node.js. Para reproducción dinámica se necesita alojar este proceso en un servicio Node.js. El ZIP original de Xuper debe permanecer local/privado; no subirlo al repositorio público.

## Estado de despliegue

La URL del manifiesto será `https://TU-DOMINIO/manifest.json` en el backend Node.js. La URL de GitHub Pages no sustituye este endpoint dinámico.
