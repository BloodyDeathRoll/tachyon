# The job loop of a PC set up by the one-file installer, started hidden at every logon
# (deploy\install-pc.ps1 registers it). It never ends:
#
#   python -m spine.pc update     a newer bundle from the Worker, if there is one (spine/pc.py);
#                                 when what the setup installs changed, deploy\setup-pc.ps1 again
#   python -m spine.worker run    the jobs, as this Windows user, under their Claude login; it stops
#                                 between two jobs when a newer bundle waits (exit 4), and round again
#
# One per PC (a mutex). Its console is hidden and every child shares it, so nothing a job starts
# (claude, node, ffmpeg) opens a window. Logs: %USERPROFILE%\.tachyon\logs\ (launcher.log, worker.log).
#
# ASCII only: Windows PowerShell 5.1 reads a script with no byte-order mark in the ANSI code page.

$ErrorActionPreference = "Continue"
. (Join-Path $PSScriptRoot "pc-env.ps1")
Set-TachyonEnv
Set-Location $TachyonApp

$mutex = New-Object System.Threading.Mutex($false, "Local\TachyonWorker")
$mine = $false
try { $mine = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { exit 0 }

$Py = Join-Path $TachyonApp ".venv\Scripts\python.exe"
$Logs = Join-Path $HOME ".tachyon\logs"
New-Item -ItemType Directory -Force $Logs | Out-Null
$Log = Join-Path $Logs "launcher.log"
function Note($m) { Add-Content -Path $Log -Value ("{0} {1}" -f (Get-Date -Format s), $m) -Encoding UTF8 }

# one child, in this console, its output in a file of its own; its exit code
function Run($name, $exe, $argv) {
  $p = Start-Process -FilePath $exe -ArgumentList $argv -NoNewWindow -PassThru -Wait -WorkingDirectory $TachyonApp `
    -RedirectStandardOutput (Join-Path $Logs "$name-out.log") -RedirectStandardError (Join-Path $Logs "$name-err.log")
  return $p.ExitCode
}

Note "started (bundle at $TachyonApp)"
while ($true) {
  if (-not (Test-Path $Py)) { Note "no .venv yet: the setup has not finished; open the setup file again"; Start-Sleep -Seconds 300; continue }
  $u = Run "update" $Py @("-X", "utf8", "-m", "spine.pc", "update")
  if ($u -eq 10 -or $u -eq 11) { Note "a newer bundle installed (exit $u)" }
  elseif ($u -ne 0) { Note "no update this time (exit $u, see update-err.log)" }
  if ($u -eq 11) {
    $s = Run "setup" "powershell.exe" @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$(Join-Path $PSScriptRoot 'setup-pc.ps1')`"", "-SkipTask", "-SkipKeys")
    Note "what the bundle installs changed: setup-pc.ps1 again (exit $s)"
  }
  $code = Run "worker" $Py @("-X", "utf8", "-m", "spine.worker", "run")
  Note "the job loop ended (exit $code)"
  if ($code -ne 4) { Start-Sleep -Seconds 60 }   # 4: a newer bundle waits, round again now
}
