# One-time setup: creates a server GUID and RCON password, enables RCON in Game.ini,
# and writes bot\config.json so the bot can connect. Safe to re-run (keeps existing values).
param(
    [string]$ServerDir = (Join-Path $PSScriptRoot '..\server'),
    [int]$GamePort = 7777,
    [int]$WebhookPort = 8090,
    [switch]$NewPassword   # generate a fresh RCON password
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$settingsFile = Join-Path $root 'server-settings.json'
$utf8 = New-Object System.Text.UTF8Encoding($false)

# --- server-settings.json (GUID + RCON password, kept out of the bot code) ---
function New-Password {
    $bytes = New-Object byte[] 18
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    ([Convert]::ToBase64String($bytes)) -replace '[+/=]', 'x'
}
if (Test-Path $settingsFile) {
    $s = Get-Content $settingsFile -Raw | ConvertFrom-Json
    if ($NewPassword) {
        $s.RconPassword = New-Password
        [IO.File]::WriteAllText($settingsFile, ($s | ConvertTo-Json), $utf8)
        Write-Host 'Generated a new RCON password'
    }
} else {
    $s = [pscustomobject]@{
        ServerGUID   = [guid]::NewGuid().ToString()
        RconPassword = New-Password
        GamePort     = $GamePort
        RconPort     = $GamePort + 2
        ServerName   = 'My PoT Modded Server'
    }
    [IO.File]::WriteAllText($settingsFile, ($s | ConvertTo-Json), $utf8)
    Write-Host "Created $settingsFile"
}

# --- Game.ini [SourceRCON] ---
$cfgDir = Join-Path $ServerDir 'PathOfTitans\Saved\Config\WindowsServer'
New-Item -ItemType Directory -Force $cfgDir | Out-Null
$ini = Join-Path $cfgDir 'Game.ini'
$text = if (Test-Path $ini) { [IO.File]::ReadAllText($ini) } else { '' }
# Drop any existing [SourceRCON] / [ServerWebhooks] sections, then append ours.
# bLogging stays false: with it on, the server writes the RCON password into its log.
$text = [regex]::Replace($text, '(?ms)^\[(SourceRCON|ServerWebhooks)\].*?(?=^\[|\z)', '').TrimEnd()
$hook = "http://127.0.0.1:$WebhookPort"
$section = @"

[SourceRCON]
bEnabled=true
bLogging=false
Password="$($s.RconPassword)"
Port=$($s.RconPort)
IP="127.0.0.1"
MaxFailedAttempts=5
Timeout=60
PageTimeout=5
MaxConnectionsPerIP=3

[ServerWebhooks]
bEnabled=true
Format="General"
PlayerChat="$hook/PlayerChat"
PlayerLogin="$hook/PlayerLogin"
PlayerLogout="$hook/PlayerLogout"
PlayerLeave="$hook/PlayerLeave"
PlayerRespawn="$hook/PlayerRespawn"
AdminCommand="$hook/AdminCommand"
"@
[IO.File]::WriteAllText($ini, ($text + "`r`n" + $section.Replace("`n", "`r`n") + "`r`n").TrimStart(), $utf8)
Write-Host "RCON enabled in $ini (127.0.0.1:$($s.RconPort), local only); webhooks -> $hook"

# --- bot\config.json ---
$botCfg = Join-Path $root 'bot\config.json'
if (-not (Test-Path $botCfg)) { Copy-Item (Join-Path $root 'bot\config.example.json') $botCfg }
$json = [IO.File]::ReadAllText($botCfg)
# Only touch keys inside the "rcon": { ... } block (the webhook block has its own "port").
$json = [regex]::Replace($json, '("rcon"\s*:\s*\{[^}]*?"password"\s*:\s*)"[^"]*"', ('${1}"' + $s.RconPassword + '"'))
$json = [regex]::Replace($json, '("rcon"\s*:\s*\{[^}]*?"port"\s*:\s*)\d+', ('${1}' + $s.RconPort))
$json = [regex]::Replace($json, '("webhook"\s*:\s*\{[^}]*?"port"\s*:\s*)\d+', ('${1}' + $WebhookPort))
[IO.File]::WriteAllText($botCfg, $json, $utf8)
Write-Host "Bot config updated: $botCfg"
