# One-line installer for another Windows machine.
# Usage (PowerShell):  .\setup.ps1 -Package .\signup-flow-bot-0.1.0.tgz
#                 or:  .\setup.ps1 -Package github:YOUR_USER/signup-flow-bot
param(
  [Parameter(Mandatory = $true)][string]$Package
)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js not found. Installing Node LTS via winget..."
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
}

npm install -g $Package
if ($LASTEXITCODE -ne 0) { Write-Error "npm install failed"; exit 1 }

$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chrome) { sfbot setup }

Write-Host "`nInstalled. Try:  sfbot --help"
