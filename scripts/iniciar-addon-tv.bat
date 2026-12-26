@echo off
rem Addon Stremio CHUPERPICANTETV en la red local (TV, telefono, otro PC).
rem Deja esta ventana abierta mientras miras la TV.
cd /d "%~dp0.."
set HOST=0.0.0.0
set PORT=8787
set XUPER_PROXY_PORT=8788
echo Iniciando CHUPERPICANTETV...
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do echo   En la TV: http://%%a:8787/manifest.json
node backend\xuper-addon.mjs
pause
