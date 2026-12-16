# A Windows PC as a Tachyon host: the Windows twin of deploy/setup-pc.sh. Everything a job needs
# (the industry study, the weekly films, the renders), then the sign-in and a task that starts the
# job loop at every logon. Jobs run under this PC's `claude` login, so its owner's Claude account
# pays for its clients. Run it from the checkout, in PowerShell, as the user who will run it:
#
#   git clone https://github.com/BloodyDeathRoll/tachyon.git $HOME\Projects\tachyon
#   cd $HOME\Projects\tachyon
#   powershell -ExecutionPolicy Bypass -File deploy\setup-pc.ps1 https://tachyon.<account>.workers.dev
#
# Idempotent: every step checks what is there. Missing tools come from winget (Python 3.12, Git,
# FFmpeg, Node.js LTS 22+) and Claude Code from its native installer; no GPU is needed (the
# voice-over runs on Gemini, spine/voice.py). The sign-in step asks for the token shown at
# <worker url>/login?pc=1. The keys (GEMINI_API_KEY, PIXABAY_KEY) are asked for once and kept in
# .env.local. -SkipTask leaves out the logon task (CI).

param(
  [Parameter(Position = 0)] [string] $Api = "",
  [switch] $SkipTask,
  [switch] $SkipKeys
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Py = Join-Path $Root ".venv\Scripts\python.exe"
$Tts = Join-Path $HOME ".cache\tachyon-tts\venv"
$Sat = Join-Path $HOME ".cache\tachyon-sat\venv"

function Say($msg) { Write-Host "`n== $msg" }
function Have($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function Refresh-Path {
  # a winget install changes the registry PATH, not this session's
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}
function Run {
  # a native command whose failure must stop the script ($ErrorActionPreference does not cover exit codes)
  $exe = $args[0]; $rest = @($args | Select-Object -Skip 1)
  & $exe @rest
  if ($LASTEXITCODE -ne 0) { throw "failed ($LASTEXITCODE): $($args -join ' ')" }
}
function Winget($id, $what) {
  if (-not (Have "winget")) { throw "$what is missing and winget is not here: install $what by hand, then run this again" }
  Write-Host "installing $what ($id)"
  winget install --id $id -e --accept-package-agreements --accept-source-agreements --silent
  Refresh-Path   # whether it took is checked below, by finding the tool
}

Say "system tools"
function Python312 {
  # the py launcher knows every installed version; `python` may be the Store's stub
  if (Have "py") { $v = & py -3.12 -c "import sys; print(sys.executable)" 2>$null; if ($LASTEXITCODE -eq 0) { return $v.Trim() } }
  if (Have "python") { $v = & python -c "import sys; print(sys.executable if sys.version_info >= (3, 12) else '')" 2>$null; if ($LASTEXITCODE -eq 0 -and $v) { return $v.Trim() } }
  return ""
}
$Base = Python312
if (-not $Base) { Winget "Python.Python.3.12" "Python 3.12"; $Base = Python312 }
if (-not $Base) { throw "Python 3.12 is installed but not found: open a new PowerShell and run this again" }
Write-Host "python: $Base"
if (-not (Have "git")) { Winget "Git.Git" "Git (Claude Code runs its shell in Git Bash)" }
if (-not (Have "ffmpeg") -or -not (Have "ffprobe")) { Winget "Gyan.FFmpeg" "FFmpeg" }
$nodeOk = $false
if (Have "node") { $nodeOk = [int]((& node -p "process.versions.node.split('.')[0]").Trim()) -ge 22 }
if (-not $nodeOk) { Winget "OpenJS.NodeJS.LTS" "Node.js LTS" }
if (-not (Have "claude")) {
  Write-Host "installing Claude Code (native installer, https://claude.ai/install.ps1)"
  Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression
  Refresh-Path
}
# the installer's folder on the user's PATH, for the logon task and for every new window
$ClaudeBin = Join-Path $HOME ".local\bin"
if (Test-Path (Join-Path $ClaudeBin "claude.exe")) {
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (($userPath -split ";") -contains $ClaudeBin)) {
    [Environment]::SetEnvironmentVariable("Path", (@($userPath, $ClaudeBin) | Where-Object { $_ }) -join ";", "User")
  }
  if (-not (($env:Path -split ";") -contains $ClaudeBin)) { $env:Path = "$ClaudeBin;$env:Path" }
}
$missing = @("git", "ffmpeg", "ffprobe", "node", "npm", "npx", "claude") | Where-Object { -not (Have $_) }
if ($missing) { throw "still missing: $($missing -join ', '). Open a new PowerShell (PATH changed) and run this again" }

Say "the spine's venv (.venv): pyyaml, playwright (HTML films), kokoro, soundfile, numpy"
if (-not (Test-Path $Py)) { Run $Base -m venv .venv }
Run $Py -m pip install -q --upgrade pip
Run $Py -m pip install -q -e ".[dev]" playwright kokoro-onnx soundfile numpy onnxruntime
Run $Py -m playwright install chromium

Say "the TTS venv ($Tts): faster-whisper (caption pass, voice-over check); CPU only"
$TtsPy = Join-Path $Tts "Scripts\python.exe"
if (-not (Test-Path $TtsPy)) { Run $Base -m venv $Tts }
Run $TtsPy -m pip install -q --upgrade pip
Run $TtsPy -m pip install -q faster-whisper numpy
Run $TtsPy -c "import faster_whisper; print('faster-whisper', faster_whisper.__version__)"

Say "the satellite venv ($Sat): rasterio (tools/spotfilm/sat.py)"
$SatPy = Join-Path $Sat "Scripts\python.exe"
if (-not (Test-Path $SatPy)) { Run $Base -m venv $Sat }
Run $SatPy -m pip install -q --upgrade pip
Run $SatPy -m pip install -q rasterio numpy
Run $SatPy -c "import rasterio; print('rasterio', rasterio.__version__)"

Say "Remotion (engines/remotion)"
Push-Location engines\remotion
try { Run npm install --no-audit --no-fund; Run npx tsc --noEmit } finally { Pop-Location }

Say "UTF-8 for Python"
# every file Tachyon reads and writes is UTF-8; Windows' default code page would garble them
[Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "User")
$env:PYTHONUTF8 = "1"

Say "keys (.env.local)"
$EnvFile = Join-Path $Root ".env.local"
if (-not (Test-Path $EnvFile)) { New-Item -ItemType File $EnvFile | Out-Null }
foreach ($k in @(@("GEMINI_API_KEY", "the voice-over (Google AI Studio, https://aistudio.google.com/apikey)"),
                 @("PIXABAY_KEY", "the footage (https://pixabay.com/api/docs/)"))) {
  $name, $what = $k
  if (Select-String -Path $EnvFile -Pattern "^$name=" -Quiet) { Write-Host "${name}: set"; continue }
  if ($SkipKeys) { Write-Host "${name}: not set (-SkipKeys)"; continue }
  $v = Read-Host "$name for $what"
  # UTF-8 without a byte-order mark (PowerShell 5's Add-Content -Encoding utf8 writes one)
  if ($v) { [IO.File]::AppendAllText($EnvFile, "$name=$($v.Trim())`n") } else { Write-Host "$name left out: add it to .env.local later" }
}

Say "the Worker"
$Cfg = Join-Path $HOME ".tachyon\worker.json"
if (-not $Api) {
  Write-Host "no Worker URL given: run ``.venv\Scripts\python.exe -m spine.worker login https://tachyon.<account>.workers.dev`` when you have it"
} elseif (Test-Path $Cfg) {
  Write-Host "signed in already ($Cfg); ``.venv\Scripts\python.exe -m spine.worker login $Api`` to change it"
} else {
  Write-Host "open $Api/login?pc=1, sign in, and paste the token it shows"
  Run $Py -m spine.worker login $Api
}

Say "Claude Code sign-in"
Write-Host "jobs run ``claude`` as this Windows user: if it is not signed in yet, run ``claude`` once in a new window and sign in with your own Claude account"

if ($SkipTask) { Write-Host "`ndone (no logon task: -SkipTask)"; exit 0 }

Say "the logon task (Tachyon worker)"
# a minimized console of its own: the jobs' child processes (claude, node, ffmpeg) share it, so no window pops up
New-Item -ItemType Directory -Force (Join-Path $HOME ".tachyon\logs") | Out-Null
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c start `"Tachyon worker`" /min `"$Py`" -X utf8 -m spine.worker run" -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "Tachyon worker" -Action $action -Trigger $trigger -Settings $settings -Description "Tachyon: the job loop (spine.worker run)" -Force | Out-Null
if (Test-Path $Cfg) {
  Start-ScheduledTask -TaskName "Tachyon worker"
  Write-Host "started; it starts again at every logon. Logs: $HOME\.tachyon\logs\worker.log"
} else {
  Write-Host "registered; it starts at the next logon, once ``spine.worker login`` has run (or: Start-ScheduledTask 'Tachyon worker')"
}
Write-Host "done"
