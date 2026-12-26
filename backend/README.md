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
- `XUPER_AUTHORIZED_RESOLVER_URL`: endpoint HTTPS oficial/propio autorizado que resuelve un canal por su código.
- `XUPER_RESOLVER_API_KEY`: clave privada de servidor para ese endpoint; configurarla solo como secreto del hosting, nunca en Git ni en el cliente.

Ejemplo de configuración de fuentes autorizadas (como variable de entorno; no guardar en Git):

```json
{
  "codigo_del_canal": "https://servidor-autorizado.example/canal/playlist.m3u8"
}
```

También se acepta un objeto por canal: `{"codigo_del_canal":{"url":"https://...","title":"Canal HD"}}`.

### Resolución dinámica autorizada

Si se configuran `XUPER_AUTHORIZED_RESOLVER_URL` y `XUPER_RESOLVER_API_KEY`, el backend envía `POST` con `{"channelCode":"CODIGO"}` y cabecera `Authorization: Bearer ...`. El servicio autorizado debe responder `{"streams":[{"url":"https://...m3u8","title":"Canal HD"}]}`. Solo se devuelven URLs HTTPS públicas sin credenciales incrustadas. La clave nunca se envía a Stremio ni se registra en logs. Este contrato permite conectar un resolver oficial; no implementa ni suplanta la identidad privada del cliente Xuper.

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
