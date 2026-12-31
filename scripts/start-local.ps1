# Use the portable demo already provisioned in this workspace.
# The app listens locally by default; -AllowLan opts into trusted network access.
# Ollama and the database always stay on 127.0.0.1.
param([switch]$NoBrowser, [switch]$LocalOnly, [switch]$AllowLan)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
$env:OLLAMA_NO_CLOUD = '1'
$env:DATABASE_URL = 'postgres://postgres@127.0.0.1:55439/postgres'
function Test-LocalPort([int]$Port) {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', $Port); return $true }
    catch { return $false }
    finally { $client.Dispose() }
}

# The portable runtime is installed in the original Windows workspace.
foreach ($file in '.local\ollama.exe', 'scripts\db-server.mjs', 'node_modules\@electric-sql\pglite', 'node_modules\pg', 'node_modules\xlsx') {
    if (!(Test-Path -LiteralPath $file)) {
        throw "Missing $file. For a fresh copy, follow Quick start in README.md."
    }
}
function Wait-LocalService([int]$Port, [string]$Name) {
    for ($i=0; $i -lt 45; $i++) {
        if (Test-LocalPort $Port) { return }
        Start-Sleep -Seconds 1
    }
    throw "$Name did not start on port $Port. See .local\$Name.err.log."
}

if (!(Test-LocalPort 11434)) {
    Start-Process .\.local\ollama.exe -ArgumentList serve -WindowStyle Hidden -RedirectStandardOutput .local\ollama.out.log -RedirectStandardError .local\ollama.err.log
}
Wait-LocalService 11434 'ollama'
if (!(Test-LocalPort 55439)) {
    Start-Process node -ArgumentList 'scripts/db-server.mjs' -WindowStyle Hidden -RedirectStandardOutput .local\pgvector.out.log -RedirectStandardError .local\pgvector.err.log
}
Wait-LocalService 55439 'pgvector'
# SearXNG (free, self-hosted) powers the web fallback for tickets the knowledge base cannot answer.
# Optional: without it the agent escalates those tickets as before.
if ($env:WEB_SEARCH -ne '0') {
    try { & (Join-Path $PSScriptRoot 'searxng.ps1') }
    catch { Write-Warning "Web search unavailable: $($_.Exception.Message) Install it with .\scripts\searxng.ps1 -Setup" }
}
if (!(Test-LocalPort 3000)) {
    # The Next.js frontend: build it when there is no build yet or the pages changed since the last one.
    $buildId = 'frontend\.next\BUILD_ID'
    $stale = !(Test-Path $buildId) -or (Get-ChildItem frontend\app, frontend\components, frontend\lib, frontend\styles, frontend\next.config.mjs, backend\src, ai\gate-2, ai\gate-3 -Recurse -File |
        Where-Object LastWriteTime -gt (Get-Item $buildId).LastWriteTime | Select-Object -First 1)
    if ($stale) {
        Write-Host 'Building the Next.js frontend (about a minute)...'
        & npm.cmd run build *> .local\next-build.log
        if ($LASTEXITCODE) { Write-Warning 'Next.js build failed (see .local\next-build.log): the app compiles pages on demand instead.' }
    }
    $appArgs = @('backend/server.js'); if ($AllowLan -and !$LocalOnly) { $appArgs += '--lan' } else { $appArgs += '--local' }
    Start-Process node -ArgumentList $appArgs -WindowStyle Hidden -RedirectStandardOutput .local\app.out.log -RedirectStandardError .local\app.err.log
}
Wait-LocalService 3000 'app'

$url = 'http://localhost:3000'
$health = Invoke-RestMethod "$url/api/health" -TimeoutSec 10
if (!$health.ok -or !$health.db -or !$health.cases) {
    throw 'The app on port 3000 did not report a loaded knowledge base.'
}
if ($health.llm -ne 'ollama') {
    throw "Port 3000 is in $($health.llm) mode. Stop the mock or retrieval-only app and run npm.cmd run local again."
}
$model = $health.models.generate
$installed = (Invoke-RestMethod 'http://127.0.0.1:11434/api/tags' -TimeoutSec 10).models
if ($installed.name -notcontains $model) {
    throw "Model missing. Run .\.local\ollama.exe pull $model and retry."
}
Write-Host "INK Service Desk | Ollama $model | $($health.cases) cases"
Write-Host ("Web search    " + $(if ($health.web.reachable) { "SearXNG on $($health.web.url)" } else { 'off (KB only)' }))
Write-Host "Application   $url"
Write-Host "Architecture  $url/architecture"
if ($AllowLan -and !$LocalOnly) {
    # Addresses colleagues on the same network can use (needs the firewall rule in README > Network access).
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -ExpandProperty IPAddress
    foreach ($ip in $ips) { Write-Host "Colleagues    http://${ip}:3000" }
}
if (!$NoBrowser) { Start-Process $url }
