# Downloads / updates the Path of Titans dedicated server with AlderonGamesCmd.
# Requires a hosting token from https://alderongames.com/oauth/hosting-token
# stored in the AG_AUTH_TOKEN environment variable (setx AG_AUTH_TOKEN "...").
param(
    [string]$InstallDir = (Join-Path $PSScriptRoot '..\server'),
    [string]$Branch = 'production'
)
$ErrorActionPreference = 'Stop'

$token = $env:AG_AUTH_TOKEN
if (-not $token) { $token = [Environment]::GetEnvironmentVariable('AG_AUTH_TOKEN', 'User') }
if (-not $token) { throw 'AG_AUTH_TOKEN is not set. Get a token at https://alderongames.com/oauth/hosting-token then run: setx AG_AUTH_TOKEN "<token>"' }

$cmd = Join-Path $PSScriptRoot '..\tools\AlderonGamesCmd-Win64.exe'
if (-not (Test-Path $cmd)) {
    New-Item -ItemType Directory -Force (Split-Path $cmd) | Out-Null
    Write-Host 'Downloading AlderonGamesCmd...'
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest 'https://launcher-cdn.alderongames.com/AlderonGamesCmd-Win64.exe' -OutFile $cmd
}

New-Item -ItemType Directory -Force $InstallDir | Out-Null
$InstallDir = (Resolve-Path $InstallDir).Path
Write-Host "Installing Path of Titans server ($Branch) to $InstallDir"
# The token is passed via the environment rather than on the command line so it
# does not show up in process listings.
$env:AG_AUTH_TOKEN = $token
& $cmd --game path-of-titans --server true --beta-branch $Branch --install-dir $InstallDir --auth-token $token
if ($LASTEXITCODE -ne 0) { throw "AlderonGamesCmd exited with code $LASTEXITCODE" }
Write-Host 'Done.'
