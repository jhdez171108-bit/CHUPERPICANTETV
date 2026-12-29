# AGENTS.md - CHUPERPICANTETV

Antes de trabajar aqui, leer `docs/BASE-XUPER-FUNCIONAL.md` (base de lo que funciona, accesos, protocolo verificado y pruebas de humo).

- Trabajar sobre este proyecto y sobre lo que ya funciona; no buscar otros proyectos similares ni reescribir el protocolo salvo que algo de la base falle en vivo.
- Si el portal Xuper vuelve a responder `portal200001` o el catalogo sale vacio: repetir las pruebas de humo y mirar la base (secciones 2 y 5); luego actualizar las constantes del proxy (comparando con `magis.js` de cristianco7/XUPER-HYDRA-PORT-WEBOS solo si hace falta).
- No reiniciar el VPS ni tocar la instancia de Miami. No tocar `site/` sin motivo.
- Editar los .js con scripts Node o PowerShell (apply_patch falla por CRLF). Verificar con `node --check`.
- Despues de cada cambio en el VPS, actualizar el repo y hacer push con `.ghpush-chuper.ps1`.
- Idioma: espanol, breve y directo.
