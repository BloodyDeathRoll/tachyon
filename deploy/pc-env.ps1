# Where a PC set up by the one-file installer keeps things, and the environment its processes
# run in. Dot-sourced by deploy/install-pc.ps1 (the setup) and deploy/run-pc.ps1 (the job loop).
#
#   %LOCALAPPDATA%\Tachyon\app     the bundle (this file is app\deploy\pc-env.ps1), .venv, clients\, .env.local
#   %LOCALAPPDATA%\Tachyon\tools   Tachyon's own Python, Node.js, FFmpeg and Git Bash: unpacked there,
#                                  no installer, no administrator, nothing added to the user's PATH
#   %USERPROFILE%\.tachyon         worker.json (the sign-in) and logs\ (as on every PC, spine/remote.py)
#
# ASCII only: Windows PowerShell 5.1 reads a script with no byte-order mark in the ANSI code page.

$TachyonBase = Join-Path $env:LOCALAPPDATA "Tachyon"
$TachyonApp = Split-Path -Parent $PSScriptRoot
$TachyonTools = Join-Path $TachyonBase "tools"
$TachyonStatus = Join-Path $TachyonBase "status.json"
$TachyonLog = Join-Path $TachyonBase "setup.log"
$TachyonTask = "Tachyon worker"

function Set-TachyonEnv {
  # the tools first: a job finds these whatever else the PC has
  $dirs = @(
    (Join-Path $TachyonTools "python\tools"),
    (Join-Path $TachyonTools "python\tools\Scripts"),
    (Join-Path $TachyonTools "node"),
    (Join-Path $TachyonTools "ffmpeg\bin"),
    (Join-Path $TachyonTools "git\cmd"),
    (Join-Path $HOME ".local\bin")
  )
  $have = $env:Path -split ";"
  $add = @($dirs | Where-Object { $have -notcontains $_ })
  if ($add.Count) { $env:Path = ($add -join ";") + ";" + $env:Path }
  $env:PYTHONUTF8 = "1"                                       # every file Tachyon reads and writes is UTF-8
  $env:TACHYON_ENV = Join-Path $TachyonApp ".env.local"       # where the keys are (spine/voice.py, spine/pc.py)
  $env:CLAUDE_CODE_GIT_BASH_PATH = Join-Path $TachyonTools "git\bin\bash.exe"   # Claude Code's Bash tool: the prompts are written for it
  $env:PIP_DISABLE_PIP_VERSION_CHECK = "1"
  $env:NPM_CONFIG_UPDATE_NOTIFIER = "false"
  $env:NPM_CONFIG_FUND = "false"
}

function Write-TachyonNote($m) {
  New-Item -ItemType Directory -Force $TachyonBase | Out-Null
  Add-Content -Path $TachyonLog -Value ("{0} {1}" -f (Get-Date -Format s), $m) -Encoding UTF8
}

# state: working | claude (waiting for the Claude sign-in) | ready | failed. The setup's window reads it.
function Write-TachyonStatus($state, $text) {
  $j = @{ state = $state; text = "$text"; at = (Get-Date -Format s) } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($TachyonStatus, $j)
  Write-TachyonNote "${state}: $text"
}

function Read-TachyonStatus {
  try { return (Get-Content -Raw $TachyonStatus | ConvertFrom-Json) } catch { return $null }
}
