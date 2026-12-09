param([Parameter(Mandatory=$true)][string]$Node)
$ErrorActionPreference = 'Stop'
$stateDir = Join-Path $env:LOCALAPPDATA 'ReturnPick/UploadState'
$credential = (Get-Content -LiteralPath (Join-Path $stateDir 'upload.dpapi') -Raw).Trim() | ConvertTo-SecureString
$credentialValue = [System.Net.NetworkCredential]::new('', $credential).Password
$profileDir = Join-Path $env:APPDATA 'returnpick-collector-desktop'
$exportDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'ReturnPick/exports'
$credentialValue | & $Node (Join-Path $PSScriptRoot 'push-exports.mjs') $profileDir $exportDir $stateDir
exit $LASTEXITCODE
