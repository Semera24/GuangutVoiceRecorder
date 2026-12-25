# Starts the Weraje Ale name recorder and opens it in the browser.
# Right-click > Run with PowerShell, or: powershell -ExecutionPolicy Bypass -File start.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host 'Node.js is not installed (https://nodejs.org).'; Read-Host 'Press Enter to close'; exit 1 }
$url = 'http://localhost:8890'
$up = $false
try { Invoke-WebRequest -UseBasicParsing -Uri "$url/api/info" -TimeoutSec 2 | Out-Null; $up = $true } catch {}
if ($up) {
  Write-Host "Recorder already running - opening $url"
  Start-Process $url
  exit 0
}
Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 2; Start-Process $u } -ArgumentList $url | Out-Null
Write-Host 'Starting recorder - keep this window open while recording. Ctrl+C to stop.'
node server.mjs
