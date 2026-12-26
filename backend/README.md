# CHUPERPICANTETV backend

This folder contains a standalone Node.js 20+ Stremio backend scaffold.

## Run locally

```bash
node backend/server.mjs
```

Set `PORT`, `HOST`, and `ADDON_BASE_URL` in the hosting environment.
Do not put provider credentials in source files, GitHub Pages, the manifest,
catalog JSON, or logs.

## Endpoints

- `GET /health`
- `GET /manifest.json`
- `GET /catalog/tv/chuperpicantetv_live.json`
- `GET /meta/tv/:id.json`
- `GET /stream/tv/:id.json`

The backend reads the existing `data/channels.json`; it does not modify the
catalog or channel identifiers.

## Playback integration status

The provider adapter in `provider-adapter.mjs` intentionally returns an empty
array. This keeps the addon honest and prevents fabricated or expired streams.
Implement it only against a documented provider API and an authorization
method approved by that provider. Store secrets as hosting-environment
variables and never log them.

GitHub Pages remains suitable for static catalog assets, but it cannot run
this Node.js process. Deploy this backend to a Node.js hosting service, then
install the backend's `/manifest.json` URL in the Stremio-compatible client.
