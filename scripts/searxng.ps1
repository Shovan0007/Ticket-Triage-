# SearXNG: free, open-source, self-hosted metasearch used for the agent's web fallback.
# No account or API key. It listens on 127.0.0.1:8888 only.
#   .\scripts\searxng.ps1 -Setup   install it once (git + Python 3.11+ needed), into %LOCALAPPDATA%\searxng
#   .\scripts\searxng.ps1          start it in the background (does nothing if it is already running)
# It is installed outside the project because the project path is too long for Windows' 260-character limit.
param([switch]$Setup, [switch]$Foreground)
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot
$home_ = if ($env:SEARXNG_HOME) { $env:SEARXNG_HOME } else { Join-Path $env:LOCALAPPDATA 'searxng' }
$src = Join-Path $home_ 'src'
$python = Join-Path $home_ 'venv\Scripts\python.exe'
$settings = Join-Path $project 'config\searxng\settings.yml'

function Test-SearxPort {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', 8888); return $true } catch { return $false } finally { $client.Dispose() }
}

if ($Setup) {
    New-Item -ItemType Directory -Force $home_ | Out-Null
    if (!(Test-Path (Join-Path $src 'searx'))) {
        git clone --depth 1 --no-checkout https://github.com/searxng/searxng.git $src
        git -C $src config core.longpaths true
        # Only the Python package is needed; some unused templates have names Windows cannot store.
        git -C $src sparse-checkout set --no-cone '/searx/' '/requirements*.txt' '/setup.py' '/pyproject.toml'
        git -C $src checkout
    }
    if (!(Test-Path $python)) { python -m venv (Join-Path $home_ 'venv') }
    & $python -m pip install -q -U pip setuptools wheel
    & $python -m pip install -q -r (Join-Path $src 'requirements.txt')
    # SearXNG imports the Unix-only pwd module (only for Valkey error messages): a tiny Windows stand-in.
    $site = & $python -c "import sysconfig; print(sysconfig.get_paths()['purelib'])"
    @'
"""Windows stand-in for the Unix pwd module: SearXNG only uses it in Valkey error messages."""
import getpass
from collections import namedtuple
struct_passwd = namedtuple("struct_passwd", "pw_name pw_passwd pw_uid pw_gid pw_gecos pw_dir pw_shell")
def getpwuid(uid):
    return struct_passwd(getpass.getuser(), "x", uid, 0, "", "", "")
'@ | Set-Content -Encoding ascii (Join-Path $site 'pwd.py')
    Write-Host "SearXNG installed in $home_. Start it with .\scripts\searxng.ps1"
    return
}

if (Test-SearxPort) { Write-Host 'SearXNG already running on http://127.0.0.1:8888'; return }
if (!(Test-Path $python) -or !(Test-Path (Join-Path $src 'searx'))) {
    throw "SearXNG is not installed. Run .\scripts\searxng.ps1 -Setup first."
}
$env:SEARXNG_SETTINGS_PATH = $settings   # SearXNG also reads SEARXNG_SECRET, if set, as its secret key
New-Item -ItemType Directory -Force (Join-Path $project '.local') | Out-Null
if ($Foreground) { Push-Location $src; try { & $python -m searx.webapp } finally { Pop-Location }; return }
Start-Process $python -ArgumentList '-m', 'searx.webapp' -WorkingDirectory $src -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $project '.local\searxng.out.log') -RedirectStandardError (Join-Path $project '.local\searxng.err.log')
for ($i = 0; $i -lt 40; $i++) { if (Test-SearxPort) { Write-Host 'SearXNG running on http://127.0.0.1:8888'; return }; Start-Sleep -Milliseconds 500 }
throw 'SearXNG did not start. See .local\searxng.err.log.'
