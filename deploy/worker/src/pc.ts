// A member's Windows PC, connected with one file (deploy/install-pc.ps1 is what that file ends
// up running). The member needs no GitHub account, types nothing and pastes nothing:
//
//   GET  /pc/setup.cmd           signed in (the Account page's "Connect this PC"): the file to
//                                double-click, with a one-time code this user has approved already
//   GET  /pc/boot.ps1            public, no secret in it: what the file runs first
//   POST /pc/link/redeem {code}  public, the code is the credential -> {token} the PC's own token
//                                (k "h", as POST /api/hosts/token mints it); 404 until approved
//   GET  /pc/link                signed in: a setup file whose code ran out or was used opens
//                                this page, which hands out a new file (src/pages/pc.ts)
//   GET  /api/pc/state           the PC asks at every start and every hour
//                                -> {bundle, clients, keys}
//   GET  /api/pc/bundle          the PC-side code as a zip (the repository is private): for a
//                                member or an admin
//   PUT  /api/admin/pc/bundle    an admin: a new bundle (deploy/bundle-pc.py), X-Version, X-Sha256
//
// A code is 128 random bits, kept as its sha256 (pc_links), good once and for an hour, and bound
// to the user who downloaded its file. Only that download makes a code: no page approves a code
// a link brings, so a link sent to a member cannot connect somebody else's PC to their account.
// The keys a PC needs for the voice-over and the footage are the operator's, held as Worker
// secrets and handed to a member's PC: nobody types a key.

import { HttpError, json } from "./http.ts";
import type { UserRow } from "./members.ts";
import { mint, SESSION_TTL_MS } from "./session.ts";

export interface PcEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  SESSION_SECRET: string;
  GEMINI_API_KEY?: string; // secret: the voice-over (spine/voice.py)
  PIXABAY_KEY?: string; // secret: the footage (tools/footage.py)
}

export const BUNDLE_KEY = ".pc/bundle.zip"; // no client id starts with a dot: never a client's file (src/cron.ts sweep keeps it)
export const FILE_TTL_MS = 60 * 60 * 1000; // a downloaded setup file: an hour to double-click it
const BUNDLE_MAX = 40 * 1024 * 1024;
const CODE = /^[0-9a-f]{32}$/;
const KEYS = ["GEMINI_API_KEY", "PIXABAY_KEY"] as const;

function newCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A code for `user`, good until now + ttl. Codes that ran out or were used go with every new one. */
async function approve(env: { DB: D1Database }, user: UserRow, code: string, ttl: number, now: number): Promise<void> {
  if (!CODE.test(code)) throw new HttpError(400, "code");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pc_links WHERE expires_at < ? OR used_at IS NOT NULL").bind(now), // ran out, or done its one job
    env.DB.prepare("INSERT INTO pc_links (code, user, expires_at) VALUES (?, ?, ?) ON CONFLICT(code) DO NOTHING").bind(await sha(code), user.id, now + ttl),
  ]);
}

/** POST /pc/link/redeem {code}: the PC's own token, once. 404 for a code no file carries, that
    ran out, or that was used: the PC cannot tell which, and sends its user for a new file.
    The code is marked used before the token is made: an answer lost on the way burns the code,
    and that PC too asks for a new file (a code good twice would be worse). */
export async function redeem(env: PcEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const code = typeof body.code === "string" ? body.code : "";
  if (!CODE.test(code)) throw new HttpError(400, "code");
  const hash = await sha(code);
  const r = await env.DB.prepare("UPDATE pc_links SET used_at = ? WHERE code = ? AND used_at IS NULL AND expires_at > ?").bind(now, hash, now).run();
  if (r.meta.changes !== 1) throw new HttpError(404, "code");
  const row = await env.DB.prepare("SELECT u.* FROM pc_links l JOIN users u ON u.id = l.user WHERE l.code = ?").bind(hash).first<UserRow>();
  if (!row) throw new HttpError(404, "code"); // the user was removed since
  return json(200, { token: await mint({ sub: String(row.id), exp: now + SESSION_TTL_MS, ep: row.host_epoch, k: "h" }, env.SESSION_SECRET) });
}

/** GET /pc/setup.cmd: the file to double-click. It saves /pc/boot.ps1 under %LOCALAPPDATA%\Tachyon
    and runs it from there: nothing in it needs a rebuild, a signature or a build tool.
    Never a script fetched and run in one PowerShell command (iex of a download, hidden): Microsoft
    Defender stops that command line as Trojan:Win32/ClickFix, before its first step. */
export async function setupFile(env: PcEnv, user: UserRow, origin: string, now: number): Promise<Response> {
  // the address goes into a .cmd line as it is: only a plain origin does (a quote or a % would be the file's own syntax)
  if (!/^https?:\/\/[\w.-]+(:\d+)?$/.test(origin)) throw new HttpError(400, "origin");
  const code = newCode();
  await approve(env, user, code, FILE_TTL_MS, now);
  const cmd = [
    "@echo off",
    "rem Tachyon Setup: connects this PC to your Tachyon account. Double-click it once.",
    `set "TACHYON_SETUP_API=${origin}"`,
    `set "TACHYON_SETUP_CODE=${code}"`,
    // Windows PowerShell finds its own modules: a window opened from PowerShell 7 hands down that one's
    'set "PSModulePath="',
    "echo Connecting this PC to Tachyon...",
    'if not exist "%LOCALAPPDATA%\\Tachyon" mkdir "%LOCALAPPDATA%\\Tachyon"',
    '"%SystemRoot%\\System32\\curl.exe" -fsSL -A "tachyon-pc/1" -o "%LOCALAPPDATA%\\Tachyon\\boot.ps1" "%TACHYON_SETUP_API%/pc/boot.ps1"',
    "if errorlevel 1 (",
    "  echo.",
    "  echo Tachyon could not be reached. Check the internet connection and open this file again.",
    '  if not "%TACHYON_SETUP_UI%"=="none" pause',
    "  exit /b 1",
    ")",
    'start "" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%LOCALAPPDATA%\\Tachyon\\boot.ps1"',
    "",
  ].join("\r\n");
  return new Response(cmd, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="Tachyon-Setup.cmd"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** GET /pc/boot.ps1: Windows PowerShell 5.1 (on every Windows 10 and 11). The PC's token (the
    file's code; a file whose code is not good any more sends its user for a new file), the bundle, then the
    bundle's own deploy/install-pc.ps1. Everything it keeps is under %LOCALAPPDATA%\Tachyon and
    ~/.tachyon; nothing needs an administrator. */
export function bootScript(): Response {
  return new Response(BOOT, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

const BOOT = String.raw`# Tachyon Setup (served by the Worker, src/pc.ts): sign this PC in, fetch the code, hand over.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$Api = ([string]$env:TACHYON_SETUP_API).TrimEnd("/")
$Base = Join-Path $env:LOCALAPPDATA "Tachyon"
$App = Join-Path $Base "app"
$Log = Join-Path $Base "setup.log"
$Agent = "tachyon-pc/1"
$Quiet = $env:TACHYON_SETUP_UI -eq "none"
New-Item -ItemType Directory -Force $Base | Out-Null
function Note($m) { Add-Content -Path $Log -Value ("{0} {1}" -f (Get-Date -Format s), $m) -Encoding UTF8 }
function Status($state, $text) {
  $j = @{ state = $state; text = $text; at = (Get-Date -Format s) } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText((Join-Path $Base "status.json"), $j)
}
function Call($method, $path, $token, $body) {
  $h = @{}
  if ($token) { $h["Authorization"] = "Bearer $token" }
  $a = @{ Method = $method; Uri = "$Api$path"; Headers = $h; UserAgent = $Agent; UseBasicParsing = $true }
  if ($null -ne $body) { $a["Body"] = ($body | ConvertTo-Json -Compress); $a["ContentType"] = "application/json" }
  Invoke-RestMethod @a
}
function Hex($n) {
  $b = New-Object byte[] $n
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  -join ($b | ForEach-Object { $_.ToString("x2") })
}
function Redeem($code) {
  # null: the code is not good (any more). Anything else is not the code's fault: no network, the Worker down
  try { return (Call "POST" "/pc/link/redeem" $null @{ code = $code }).token }
  catch {
    $r = $_.Exception.Response
    if ($r -and [int]$r.StatusCode -eq 404) { return $null }
    throw "Tachyon could not be reached. Check the internet connection, then open the setup file again. ($($_.Exception.Message))"
  }
}
function NewHostId() {
  $n = ($env:COMPUTERNAME -replace "[^A-Za-z0-9_-]+", "-").Trim("-")
  if (-not $n) { $n = "pc" }
  if ($n.Length -gt 50) { $n = $n.Substring(0, 50) }
  return "$n-" + (Hex 3)
}
try {
  if (-not $Api) { throw "This file has no Tachyon address in it. Download it again from your Account page." }
  Note "setup started for $Api"
  Status "working" "Connecting this PC to Tachyon"
  $CfgDir = Join-Path $HOME ".tachyon"
  $CfgFile = Join-Path $CfgDir "worker.json"
  $Token = $null; $HostId = $null; $Saved = $null
  if (Test-Path $CfgFile) {
    try {
      $old = Get-Content -Raw $CfgFile | ConvertFrom-Json
      if ($old.api -eq $Api -and $old.token) { $Saved = $old; $HostId = $old.host }
    } catch { Note "the saved sign-in cannot be read: $_" }
  }
  # the file's code first: the file is its downloader's, whoever connected this PC before
  if ($env:TACHYON_SETUP_CODE) { $Token = Redeem $env:TACHYON_SETUP_CODE }
  if (-not $Token -and $Saved) {
    # the code was used (this file, opened again): the PC's own sign-in still counts
    try { Call "GET" "/api/pc/state" $Saved.token $null | Out-Null; $Token = $Saved.token } catch { Note "the saved sign-in is not good any more: $_" }
  }
  if (-not $Token) {
    # the file's code ran out or was used (a file works once, within an hour of its download):
    # only a new file from the signed-in Account page connects this PC, never a code made here
    Note "the file's code is not good any more: a new file is needed"
    if (-not $Quiet) { Start-Process "$Api/pc/link" }
    throw "This setup file can no longer be used: it works once, within an hour of its download. A new one is on the page that just opened in your browser. Download it and open it."
  }
  if (-not $HostId) { $HostId = NewHostId }
  New-Item -ItemType Directory -Force $CfgDir | Out-Null
  [IO.File]::WriteAllText($CfgFile, (@{ api = $Api; token = $Token; host = $HostId } | ConvertTo-Json))
  # the Account page lists it from now on: "Setting up" until its job loop registers what it can do
  try { Call "POST" "/api/hosts" $Token @{ id = $HostId; name = $env:COMPUTERNAME; clients = @(); caps = @() } | Out-Null }
  catch {
    $r = $_.Exception.Response
    if ($r -and [int]$r.StatusCode -eq 409) {
      # this PC's name on the list is another member's (they connected it before): a name of its own for this one
      $HostId = NewHostId
      [IO.File]::WriteAllText($CfgFile, (@{ api = $Api; token = $Token; host = $HostId } | ConvertTo-Json))
      try { Call "POST" "/api/hosts" $Token @{ id = $HostId; name = $env:COMPUTERNAME; clients = @(); caps = @() } | Out-Null } catch { Note "not listed yet: $_" }
    } else { Note "not listed yet: $_" }
  }
  Note "signed in as host $HostId"

  Status "working" "Downloading Tachyon"
  $state = Call "GET" "/api/pc/state" $Token $null
  if (-not $state.bundle) { throw "Tachyon has no PC software to hand out yet. Ask your Tachyon admin." }
  $Zip = Join-Path $Base "bundle.zip"
  try { Invoke-WebRequest -Uri "$Api/api/pc/bundle" -Headers @{ Authorization = "Bearer $Token" } -UserAgent $Agent -UseBasicParsing -OutFile $Zip }
  catch {
    $r = $_.Exception.Response
    # the code is for a client's people: an account that is in no client yet has nothing to make
    if ($r -and [int]$r.StatusCode -eq 403) { throw "Your Tachyon account is not part of a client yet, so there is nothing for this PC to do. Ask your Tachyon admin to add you to your client, then open the setup file again." }
    throw
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  $in = [IO.File]::OpenRead($Zip)
  try { $got = ([BitConverter]::ToString($sha.ComputeHash($in)) -replace "-", "").ToLower() } finally { $in.Dispose(); $sha.Dispose() }
  if ($got -ne $state.bundle.sha) {
    # a newer version may have been put between the two requests: ask once more what the newest is
    $state = Call "GET" "/api/pc/state" $Token $null
    if ($got -ne $state.bundle.sha) { throw "The download is damaged (its checksum does not match). Try again." }
  }
  New-Item -ItemType Directory -Force $App | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xf $Zip -C $App
  if ($LASTEXITCODE -ne 0) { throw "Could not unpack Tachyon (tar exit $LASTEXITCODE)." }
  Remove-Item $Zip -Force
  Note "bundle $($state.bundle.version) unpacked"
  $Install = Join-Path $App "deploy\install-pc.ps1"
  if (-not (Test-Path $Install)) { throw "The download has no installer in it. Ask your Tachyon admin." }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Install
  exit $LASTEXITCODE
} catch {
  Note "failed: $_"
  Status "failed" "$_"
  if (-not $Quiet) {
    Add-Type -AssemblyName System.Windows.Forms
    $nl = [Environment]::NewLine
    [System.Windows.Forms.MessageBox]::Show("$_$nl$nl" + "Details: $Log", "Tachyon Setup", "OK", "Error") | Out-Null
  }
  exit 1
}
`;

/** GET /api/pc/state: what a member's PC needs to know of itself. `clients`: the clients this
    user is a member of (the rows, not an admin's reach: an admin's own PC holds what its folders
    say). `keys`: the operator's, for a member or an admin only. */
export async function state(env: PcEnv, user: UserRow): Promise<Response> {
  const head = await env.MEDIA.head(BUNDLE_KEY);
  const clients = (await env.DB.prepare("SELECT client FROM memberships WHERE user = ? ORDER BY client").bind(user.id).all<{ client: string }>()).results.map((r) => r.client);
  const keys: Record<string, string> = {};
  if (clients.length || user.admin) for (const k of KEYS) if (env[k]) keys[k] = env[k]!;
  return json(200, {
    bundle: head ? { version: head.customMetadata?.version ?? "", sha: head.customMetadata?.sha ?? "", size: head.size } : null,
    clients,
    keys,
  });
}

/** GET /api/pc/bundle: the zip, for a member's or an admin's PC. The code is private: somebody
    who can sign in but works for no client has no use for it. */
export async function bundle(env: PcEnv, user: UserRow): Promise<Response> {
  if (!user.admin && !(await env.DB.prepare("SELECT 1 FROM memberships WHERE user = ? LIMIT 1").bind(user.id).first())) throw new HttpError(403, "member");
  const obj = await env.MEDIA.get(BUNDLE_KEY);
  if (!obj) throw new HttpError(404, "bundle");
  return new Response(obj.body, {
    headers: { "Content-Type": "application/zip", "Content-Length": String(obj.size), "Cache-Control": "private, no-store", "X-Version": obj.customMetadata?.version ?? "", "X-Sha256": obj.customMetadata?.sha ?? "" },
  });
}

/** PUT /api/admin/pc/bundle: a new bundle in place of the last. The sha is checked here, so a PC
    never downloads a file that differs from what its admin built. */
export async function putBundle(req: Request, env: PcEnv): Promise<Response> {
  const version = req.headers.get("X-Version") ?? "";
  const want = req.headers.get("X-Sha256") ?? "";
  if (!/^[\w.-]{1,64}$/.test(version)) throw new HttpError(400, "version");
  if (!/^[0-9a-f]{64}$/.test(want)) throw new HttpError(400, "sha");
  const len = Number(req.headers.get("Content-Length"));
  if (!req.body || !Number.isInteger(len) || len <= 0) throw new HttpError(411, "length");
  if (len > BUNDLE_MAX) throw new HttpError(413, "size");
  // read whole, to check the sha before anything is stored: 40 MB at most, in a Worker's 128 MB
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > BUNDLE_MAX) throw new HttpError(413, "size");
  const d = await crypto.subtle.digest("SHA-256", bytes);
  const got = [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (got !== want) throw new HttpError(400, "sha", "the file is not the one the sha names");
  await env.MEDIA.put(BUNDLE_KEY, bytes, { httpMetadata: { contentType: "application/zip" }, customMetadata: { version, sha: got } });
  return json(200, { version, sha: got, size: bytes.byteLength });
}
