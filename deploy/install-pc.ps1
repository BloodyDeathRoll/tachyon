# The one-file setup of a member's Windows PC, second part. The file a member double-clicks
# (Tachyon-Setup.cmd, deploy/worker/src/pc.ts) has signed the PC in and unpacked this bundle;
# this script does the rest with nothing typed and no administrator:
#
#   1. Tachyon's own tools, unpacked under %LOCALAPPDATA%\Tachyon\tools: Python 3.12, Node.js 22,
#      FFmpeg, Git Bash (Claude Code's Bash tool), and Claude Code from its own installer
#   2. deploy\setup-pc.ps1: the venvs, Playwright's browser, Remotion (the same steps as a checkout)
#   3. the keys and the clients' folders (python -m spine.pc sync): the Worker hands them over
#   4. the Claude sign-in: a browser window, the member's own Claude account
#   5. the job loop: started now, and at every logon (deploy\run-pc.ps1)
#
# With no switch it shows a small window and starts itself again, hidden, with -Work: the window
# reads %LOCALAPPDATA%\Tachyon\status.json, the work writes it. Run it again any time: every step
# checks what is there.
#
#   TACHYON_SETUP_UI=none        no window (CI): wait for the work, exit with its code
#   TACHYON_SETUP_UI=autoclose   the window, closed by itself at the end (CI: the window's own code runs)
#   TACHYON_SETUP_CLAUDE=skip    leave out the Claude sign-in (CI has no account)
#   TACHYON_SETUP_FFMPEG_FIRST=<url>   a host asked for FFmpeg before the others (CI: one that fails)
#   -AutostartOnly [-Autostart run]   register the start at logon and stop (CI checks both ways)
#
# ASCII only: Windows PowerShell 5.1 reads a script with no byte-order mark in the ANSI code page.

param(
  [switch] $Work,
  [ValidateSet("task", "run")] [string] $Autostart = "task",
  [switch] $AutostartOnly
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
. (Join-Path $PSScriptRoot "pc-env.ps1")
$Agent = "tachyon-pc/1"
$Launcher = Join-Path $PSScriptRoot "run-pc.ps1"
$Py = Join-Path $TachyonApp ".venv\Scripts\python.exe"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

# -- the start at logon --------------------------------------------------------------------------
# A task at logon, as deploy\setup-pc.ps1 registers on a checkout. Where Windows refuses a
# logon task to this user, the user's own Run key does the same with no rights at all.
function Register-Autostart($how) {
  $arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launcher`""
  if ($how -eq "task") {
    try {
      $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg -WorkingDirectory $TachyonApp
      $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
      Register-ScheduledTask -TaskName $TachyonTask -Action $action -Trigger $trigger -Settings $settings -Description "Tachyon: the job loop (deploy\run-pc.ps1)" -Force | Out-Null
      Remove-ItemProperty -Path $RunKey -Name $TachyonTask -ErrorAction SilentlyContinue
      return "task"
    } catch {
      Write-TachyonNote "no logon task ($_): the Run key instead"
    }
  }
  if (-not (Test-Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
  Set-ItemProperty -Path $RunKey -Name $TachyonTask -Value "powershell.exe $arg"
  return "run"
}

if ($AutostartOnly) {
  Write-Host ("autostart: " + (Register-Autostart $Autostart))
  exit 0
}

# -- the window ----------------------------------------------------------------------------------
if (-not $Work) {
  New-Item -ItemType Directory -Force $TachyonBase | Out-Null
  Write-TachyonStatus "working" "Starting"
  $argv = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"", "-Work", "-Autostart", $Autostart)
  $child = Start-Process -FilePath "powershell.exe" -ArgumentList $argv -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $TachyonBase "setup-out.log") -RedirectStandardError (Join-Path $TachyonBase "setup-err.log")
  $null = $child.Handle   # kept, so ExitCode is there when it ends
  if ($env:TACHYON_SETUP_UI -eq "none") {
    $child.WaitForExit()
    exit $child.ExitCode
  }
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $form = New-Object System.Windows.Forms.Form
  $form.Text = "Tachyon Setup"
  $form.ClientSize = New-Object System.Drawing.Size(480, 210)
  $form.StartPosition = "CenterScreen"
  $form.FormBorderStyle = "FixedDialog"
  $form.MaximizeBox = $false
  $form.BackColor = [System.Drawing.Color]::White
  $title = New-Object System.Windows.Forms.Label
  $title.Text = "Connecting this PC to Tachyon"
  $title.Font = New-Object System.Drawing.Font("Segoe UI", 13, [System.Drawing.FontStyle]::Bold)
  $title.SetBounds(24, 20, 432, 30)
  $text = New-Object System.Windows.Forms.Label
  $text.Text = "Starting"
  $text.Font = New-Object System.Drawing.Font("Segoe UI", 10)
  $text.SetBounds(24, 58, 432, 66)
  $bar = New-Object System.Windows.Forms.ProgressBar
  $bar.Style = "Marquee"
  $bar.MarqueeAnimationSpeed = 30
  $bar.SetBounds(24, 132, 432, 12)
  $hint = New-Object System.Windows.Forms.Label
  $hint.Text = "This takes a few minutes. You can keep using your PC."
  $hint.Font = New-Object System.Drawing.Font("Segoe UI", 9)
  $hint.ForeColor = [System.Drawing.Color]::Gray
  $hint.SetBounds(24, 156, 330, 40)
  $close = New-Object System.Windows.Forms.Button
  $close.Text = "Close"
  $close.SetBounds(366, 160, 90, 30)
  $close.Visible = $false
  $close.Add_Click({ $form.Close() })
  $form.Controls.AddRange([System.Windows.Forms.Control[]] @($title, $text, $bar, $hint, $close))
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 1000
  $timer.Add_Tick({
    $s = Read-TachyonStatus
    $state = "working"
    if ($s) { $state = $s.state; $text.Text = $s.text }
    if ($child.HasExited -and $state -ne "ready" -and $state -ne "failed") {
      $state = "failed"
      $text.Text = "The setup stopped before it finished."
    }
    if ($state -eq "claude") { $title.Text = "Sign in to Claude" }
    elseif ($state -eq "working") { $title.Text = "Connecting this PC to Tachyon" }
    if ($state -eq "ready" -or $state -eq "failed") {
      $timer.Stop()
      $bar.Visible = $false
      $close.Visible = $true
      if ($state -eq "ready") {
        $title.Text = "This PC is connected"
        $hint.Text = "Tachyon starts by itself whenever you log in to Windows."
      } else {
        $title.Text = "The setup did not finish"
        $hint.Text = "Open the downloaded file again to retry. Details: $TachyonLog"
      }
      $form.Activate()
      if ($env:TACHYON_SETUP_UI -eq "autoclose") { $form.Close() }
    }
  })
  $timer.Start()
  [System.Windows.Forms.Application]::Run($form)
  if ($env:TACHYON_SETUP_UI -eq "autoclose") { $child.WaitForExit(); exit $child.ExitCode }
  exit 0   # closing the window does not stop the work
}

# -- the work ------------------------------------------------------------------------------------
# The tries are this loop's, never curl's own --retry: curl waits out a 503's Retry-After (a host that
# was down held each try for 20 minutes), and with --retry-max-time it gives up with exit code 0.
# $tries 1 is for a file that has a second host: one request, then the next host.
# A host that does not connect in 20 s, or sends under 1 KB/s for 30 s, is given up on.
function Fetch($url, $out, $tries = 3) {
  $curl = Join-Path $env:SystemRoot "System32\curl.exe"
  for ($i = 1; $i -le $tries; $i++) {
    try {
      if (Test-Path $out) { Remove-Item -Force $out }
      if (Test-Path $curl) {
        & $curl -fsSL --connect-timeout 20 --speed-limit 1000 --speed-time 30 -A $Agent -o $out $url
        if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
        if (-not (Test-Path $out) -or (Get-Item $out).Length -eq 0) { throw "nothing came" }
      } else {
        Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -UserAgent $Agent
      }
      return
    } catch {
      Write-TachyonNote "download failed ($i of $tries): $url ($_)"
      if ($i -eq $tries) { throw "Could not download $url. Check the internet connection and open the setup file again." }
      Start-Sleep -Seconds (5 * $i)
    }
  }
}

function Unpack($archive, $dest) {
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  New-Item -ItemType Directory -Force $dest | Out-Null
  & (Join-Path $env:SystemRoot "System32\tar.exe") -xf $archive -C $dest | Out-Null
  return ($LASTEXITCODE -eq 0)
}

# an archive with one folder at its top: that folder's contents become $dir's
function Flatten($dir) {
  $kids = @(Get-ChildItem -Force $dir)
  if ($kids.Count -eq 1 -and $kids[0].PSIsContainer) {
    $tmp = "$dir.flat"
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    Move-Item $kids[0].FullName $tmp
    Remove-Item -Recurse -Force $dir
    Move-Item $tmp $dir
  }
}

# One tool under tools\<name>: there already when its probe file is, else built in <name>.new and
# moved into place whole, so a setup cut off halfway leaves nothing that looks installed.
function Tool($name, $probe, [scriptblock] $install) {
  $dest = Join-Path $TachyonTools $name
  if (Test-Path (Join-Path $dest $probe)) { Write-TachyonNote "${name}: here already"; return }
  $new = "$dest.new"
  if (Test-Path $new) { Remove-Item -Recurse -Force $new }
  & $install $new
  if (-not (Test-Path (Join-Path $new $probe))) { throw "$name did not unpack ($probe is missing)." }
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Move-Item $new $dest
  Write-TachyonNote "${name}: installed"
}

function Get-Python($new) {
  # python.org's own NuGet package: the whole of Python (venv, pip) as a zip, nothing to install
  $pkg = Join-Path $TachyonTools "python.nupkg"
  Fetch "https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg" $pkg
  if (-not (Unpack $pkg $new)) { throw "Could not unpack Python." }
  Remove-Item $pkg -Force
}

function Get-Node($new) {
  $all = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing -UserAgent $Agent
  $v = ($all | Where-Object { $_.version -like "v22.*" -and $_.files -contains "win-x64-zip" } | Select-Object -First 1).version
  if (-not $v) { throw "nodejs.org lists no Node.js 22 for Windows." }
  $zip = Join-Path $TachyonTools "node.zip"
  Fetch "https://nodejs.org/dist/$v/node-$v-win-x64.zip" $zip
  if (-not (Unpack $zip $new)) { throw "Could not unpack Node.js." }
  Flatten $new
  Remove-Item $zip -Force
}

function Get-Ffmpeg($new) {
  $zip = Join-Path $TachyonTools "ffmpeg.zip"
  $from = @("https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
            "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip")
  if ($env:TACHYON_SETUP_FFMPEG_FIRST) { $from = @($env:TACHYON_SETUP_FFMPEG_FIRST) + $from }
  # each host once, in turn, twice over: a host that is down costs seconds, not the hour it did
  $got = $false
  foreach ($round in 1, 2) {
    foreach ($url in $from) {
      try {
        Fetch $url $zip 1
        if ((Unpack $zip $new)) { Flatten $new; if (Test-Path (Join-Path $new "bin\ffmpeg.exe")) { $got = $true; break } }
        Write-TachyonNote "ffmpeg not from ${url}: no bin\ffmpeg.exe came out of the archive"
      } catch { Write-TachyonNote "ffmpeg not from ${url}: $_" }
    }
    if ($got) { break }
  }
  if (Test-Path $zip) { Remove-Item $zip -Force }
}

function Get-Git($new) {
  # Git for Windows, portable: Claude Code runs its Bash tool in its bash.exe
  $url = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe"
  try {
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/git-for-windows/git/releases/latest" -UseBasicParsing -UserAgent $Agent
    $a = $rel.assets | Where-Object { $_.name -match "^PortableGit-.*-64-bit\.7z\.exe$" } | Select-Object -First 1
    if ($a) { $url = $a.browser_download_url }
  } catch { Write-TachyonNote "the newest Git is not known ($_): the pinned one" }
  $exe = Join-Path $TachyonTools "portablegit.7z.exe"
  Fetch $url $exe
  # it is a 7-Zip archive that unpacks itself: tar reads it with no window; if it cannot, the file's own unpacker
  $ok = Unpack $exe $new
  if (-not ($ok -and (Test-Path (Join-Path $new "bin\bash.exe")))) {
    Write-TachyonNote "git: tar could not read the archive, running its own unpacker"
    if (Test-Path $new) { Remove-Item -Recurse -Force $new }
    $p = Start-Process -FilePath $exe -ArgumentList "-o`"$new`"", "-y" -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Could not unpack Git (exit $($p.ExitCode))." }
  }
  Remove-Item $exe -Force
}

function Find-Claude {
  $c = Get-Command claude -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  return $null
}

function Test-ClaudeSignedIn($claude) {
  # `claude auth status` exits 0 when signed in, 1 when not
  $p = Start-Process -FilePath $claude -ArgumentList "auth", "status" -WindowStyle Hidden -PassThru -Wait `
    -RedirectStandardOutput (Join-Path $TachyonBase "claude-status.out") -RedirectStandardError (Join-Path $TachyonBase "claude-status.err")
  Remove-Item (Join-Path $TachyonBase "claude-status.out"), (Join-Path $TachyonBase "claude-status.err") -Force -ErrorAction SilentlyContinue
  return ($p.ExitCode -eq 0)
}

try {
  Set-Location $TachyonApp
  Set-TachyonEnv
  New-Item -ItemType Directory -Force $TachyonTools | Out-Null
  Write-TachyonNote "the work started (bundle at $TachyonApp)"

  Write-TachyonStatus "working" "Getting the tools (1 of 5): Python"
  Tool "python" "tools\python.exe" { param($d) Get-Python $d }
  Write-TachyonStatus "working" "Getting the tools (2 of 5): Node.js"
  Tool "node" "node.exe" { param($d) Get-Node $d }
  Write-TachyonStatus "working" "Getting the tools (3 of 5): FFmpeg"
  Tool "ffmpeg" "bin\ffmpeg.exe" { param($d) Get-Ffmpeg $d }
  Write-TachyonStatus "working" "Getting the tools (4 of 5): Git Bash"
  Tool "git" "bin\bash.exe" { param($d) Get-Git $d }
  Write-TachyonStatus "working" "Getting the tools (5 of 5): Claude Code"
  if (-not (Find-Claude)) {
    # its own installer (https://claude.ai/install.ps1), in a process of its own: it needs no administrator
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "`$ProgressPreference='SilentlyContinue'; Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression"
    if (-not (Find-Claude)) { throw "Claude Code did not install." }
  }
  $missing = @("python", "node", "npm", "npx", "ffmpeg", "ffprobe", "git", "claude") | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) }
  if ($missing) { throw "Still missing after the install: $($missing -join ', ')." }

  Write-TachyonStatus "working" "Installing Tachyon. This is the long part: a few minutes."
  # the three venvs on Tachyon's own Python, whatever other Python the PC has; setup-pc.ps1 fills them
  $base = Join-Path $TachyonTools "python\tools\python.exe"
  foreach ($venv in @((Join-Path $TachyonApp ".venv"), (Join-Path $HOME ".cache\tachyon-tts\venv"), (Join-Path $HOME ".cache\tachyon-sat\venv"))) {
    if (-not (Test-Path (Join-Path $venv "Scripts\python.exe"))) {
      & $base -m venv $venv
      if ($LASTEXITCODE -ne 0) { throw "Could not make the Python environment at $venv." }
    }
  }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "setup-pc.ps1") -SkipTask -SkipKeys
  if ($LASTEXITCODE -ne 0) { throw "Tachyon did not install (setup-pc.ps1 exit $LASTEXITCODE)." }

  Write-TachyonStatus "working" "Fetching your keys and your clients"
  & $Py -X utf8 -m spine.pc sync
  if ($LASTEXITCODE -ne 0) { throw "Could not read your keys and clients from Tachyon (exit $LASTEXITCODE)." }

  if ($env:TACHYON_SETUP_CLAUDE -ne "skip") {
    $claude = Find-Claude
    if (-not (Test-ClaudeSignedIn $claude)) {
      Write-TachyonStatus "claude" "A browser window opened: sign in with your own Claude account. If the black window asks for a code, paste the one the browser shows."
      Start-Process -FilePath $claude -ArgumentList "auth", "login"   # its own window, gone when the sign-in is done
      $until = (Get-Date).AddMinutes(20)
      $in = $false
      while (-not $in -and (Get-Date) -lt $until) { Start-Sleep -Seconds 4; $in = Test-ClaudeSignedIn $claude }
      if (-not $in) { throw "Claude is not signed in yet. Open the setup file again and sign in to Claude when the browser opens." }
    }
    Write-TachyonNote "claude: signed in"
  }

  Write-TachyonStatus "working" "Starting Tachyon"
  $how = Register-Autostart $Autostart
  Write-TachyonNote "starts at every logon ($how)"
  $wlog = Join-Path $HOME ".tachyon\logs\worker.log"
  $seen = 0
  if (Test-Path $wlog) { $seen = (Get-Item $wlog).Length }
  # one job loop per PC (deploy\run-pc.ps1 holds this mutex): one from an earlier setup stays as it is
  $held = $null
  $up = [Threading.Mutex]::TryOpenExisting("Local\TachyonWorker", [ref] $held)
  if ($up) { $held.Dispose(); Write-TachyonNote "the job loop runs already" }
  else { Start-Process -FilePath "powershell.exe" -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "`"$Launcher`"" }
  $until = (Get-Date).AddSeconds(180)
  while (-not $up -and (Get-Date) -lt $until) {
    Start-Sleep -Seconds 2
    if (Test-Path $wlog) {
      $fs = [IO.File]::Open($wlog, "Open", "Read", "ReadWrite")
      try {
        if ($fs.Length -gt $seen) {
          $fs.Position = $seen
          $new = (New-Object IO.StreamReader($fs)).ReadToEnd()
          if ($new -match "registered") { $up = $true }
        } elseif ($fs.Length -lt $seen) { $seen = 0 }
      } finally { $fs.Close() }
    }
  }
  if (-not $up) { throw "Tachyon is installed but its job loop did not answer yet. Log out of Windows and in again, or open the setup file again." }
  Write-TachyonStatus "ready" "This PC makes your videos from now on, on your own Claude account. You can close this window."
  exit 0
} catch {
  Write-TachyonStatus "failed" "$_"
  exit 1
}
