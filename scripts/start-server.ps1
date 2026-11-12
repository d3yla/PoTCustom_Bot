# Starts the Path of Titans dedicated server using values from server-settings.json.
param(
    [string]$ServerDir = (Join-Path $PSScriptRoot '..\server'),
    [string]$Map = 'Island',
    [int]$MaxPlayers = 50,
    [switch]$NoBattlEye   # local testing only: lets you join via Direct Connect (passes -NoBE)
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
$settingsFile = Join-Path $root 'server-settings.json'
if (-not (Test-Path $settingsFile)) { throw 'Run scripts\setup-rcon.ps1 first.' }
$s = Get-Content $settingsFile -Raw | ConvertFrom-Json

if (-not $env:AG_AUTH_TOKEN) { $env:AG_AUTH_TOKEN = [Environment]::GetEnvironmentVariable('AG_AUTH_TOKEN', 'User') }
if (-not $env:AG_AUTH_TOKEN) { throw 'AG_AUTH_TOKEN is not set.' }

$exe = Join-Path $ServerDir 'PathOfTitans\Binaries\Win64\PathOfTitansServer-Win64-Shipping.exe'
if (-not (Test-Path $exe)) { throw "Server not found at $exe - run scripts\install-server.ps1" }

$serverArgs = @(
    "$Map`?listen`?MaxPlayers=$MaxPlayers",
    "-ServerName=`"$($s.ServerName)`"",
    "-ServerGUID=$($s.ServerGUID)",
    '-BranchKey=production',
    '-Database=Local',
    "-Port=$($s.GamePort)",
    "-RconPort=$($s.RconPort)",
    '-log'
)
if ($NoBattlEye) { $serverArgs += '-NoBE' }
Write-Host "Starting: $exe $($serverArgs -join ' ')"
Start-Process -FilePath $exe -ArgumentList $serverArgs -WorkingDirectory (Split-Path $exe)
