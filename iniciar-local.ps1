$ErrorActionPreference = 'Stop'
$runtime = Get-Command node -ErrorAction SilentlyContinue
if (-not $runtime) {
  Write-Host 'No se encontró Node.js. Instala Node.js 22 o posterior y vuelve a abrir este archivo.' -ForegroundColor Red
  Read-Host 'Presiona Enter para cerrar'
  exit 1
}
$server = Join-Path $PSScriptRoot 'server.local.mjs'
Write-Host 'EVENTPASS Local iniciando…' -ForegroundColor Cyan
Write-Host 'Cuando aparezca la dirección, ábrela en tu navegador. Mantén esta ventana abierta.'
& $runtime.Source $server


